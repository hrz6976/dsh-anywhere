/*
 * dsh-fsd: lightweight guest filesystem daemon for dsh-browser (static aarch64 musl).
 *
 * Speaks a binary-framed RPC protocol over stdin (requests) and stdout (responses + inotify events):
 *   [u32 headerLen LE] [u32 bodyLen LE] [UTF-8 JSON header] [raw body bytes]
 *
 * Design goals:
 * - Zero external dependencies, < 1 MiB RSS, ~1 ms cold start.
 * - Single-RPC directory listing with full stat metadata.
 * - Atomic version-checked writes with openat2(RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS) confinement.
 * - Single-directory inotify event streaming multiplexed with RPC via poll().
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/inotify.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>
#include <linux/vm_sockets.h>

#ifndef SYS_openat2
#define SYS_openat2 437
#endif

#ifndef RESOLVE_BENEATH
#define RESOLVE_BENEATH 0x08
#endif
#ifndef RESOLVE_NO_MAGICLINKS
#define RESOLVE_NO_MAGICLINKS 0x02
#endif

struct kw_open_how {
    uint64_t flags;
    uint64_t mode;
    uint64_t resolve;
};

static int sys_openat2(int dirfd, const char *path, uint64_t flags, uint64_t mode, uint64_t resolve) {
    struct kw_open_how how;
    memset(&how, 0, sizeof(how));
    how.flags = flags;
    how.mode = mode;
    how.resolve = resolve;
    return (int)syscall(SYS_openat2, dirfd, path, &how, sizeof(how));
}

/* ── dynamic byte buffer ──────────────────────────────────────────────────── */

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} Buf;

static void buf_init(Buf *b) {
    b->data = NULL;
    b->len = 0;
    b->cap = 0;
}

static void buf_free(Buf *b) {
    free(b->data);
    b->data = NULL;
    b->len = 0;
    b->cap = 0;
}

static bool buf_reserve(Buf *b, size_t extra) {
    if (b->len + extra + 1 <= b->cap) return true;
    size_t ncap = b->cap ? b->cap * 2 : 256;
    while (ncap < b->len + extra + 1) ncap *= 2;
    char *p = realloc(b->data, ncap);
    if (!p) return false;
    b->data = p;
    b->cap = ncap;
    return true;
}

static void buf_put(Buf *b, const char *s, size_t n) {
    if (!buf_reserve(b, n)) return;
    memcpy(b->data + b->len, s, n);
    b->len += n;
    b->data[b->len] = '\0';
}

static void buf_puts(Buf *b, const char *s) {
    buf_put(b, s, strlen(s));
}

static void buf_putc(Buf *b, char c) {
    buf_put(b, &c, 1);
}

static void buf_put_u64(Buf *b, uint64_t v) {
    char tmp[32];
    int n = snprintf(tmp, sizeof(tmp), "%llu", (unsigned long long)v);
    if (n > 0) buf_put(b, tmp, (size_t)n);
}

static void buf_put_i64(Buf *b, int64_t v) {
    char tmp[32];
    int n = snprintf(tmp, sizeof(tmp), "%lld", (long long)v);
    if (n > 0) buf_put(b, tmp, (size_t)n);
}

static void buf_put_json_str(Buf *b, const char *s) {
    buf_putc(b, '"');
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        unsigned char c = *p;
        if (c == '"') buf_puts(b, "\\\"");
        else if (c == '\\') buf_puts(b, "\\\\");
        else if (c == '\b') buf_puts(b, "\\b");
        else if (c == '\f') buf_puts(b, "\\f");
        else if (c == '\n') buf_puts(b, "\\n");
        else if (c == '\r') buf_puts(b, "\\r");
        else if (c == '\t') buf_puts(b, "\\t");
        else if (c < 0x20) {
            char esc[8];
            snprintf(esc, sizeof(esc), "\\u%04x", c);
            buf_puts(b, esc);
        } else {
            buf_putc(b, (char)c);
        }
    }
    buf_putc(b, '"');
}

/* ── binary framing I/O ───────────────────────────────────────────────────── */

static bool read_exact(int fd, void *dst, size_t n) {
    uint8_t *p = (uint8_t *)dst;
    size_t got = 0;
    while (got < n) {
        ssize_t r = read(fd, p + got, n - got);
        if (r == 0) return false;
        if (r < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        got += (size_t)r;
    }
    return true;
}

static bool write_exact(int fd, const void *src, size_t n) {
    const uint8_t *p = (const uint8_t *)src;
    size_t sent = 0;
    while (sent < n) {
        ssize_t w = write(fd, p + sent, n - sent);
        if (w < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        sent += (size_t)w;
    }
    return true;
}

static int g_in_fd = STDIN_FILENO;
static int g_out_fd = STDOUT_FILENO;

static void send_frame(const char *hdr, size_t hdr_len, const void *body, size_t body_len) {
    uint8_t prefix[8];
    uint32_t hl = (uint32_t)hdr_len;
    uint32_t bl = (uint32_t)body_len;
    prefix[0] = (uint8_t)(hl & 0xff);
    prefix[1] = (uint8_t)((hl >> 8) & 0xff);
    prefix[2] = (uint8_t)((hl >> 16) & 0xff);
    prefix[3] = (uint8_t)((hl >> 24) & 0xff);
    prefix[4] = (uint8_t)(bl & 0xff);
    prefix[5] = (uint8_t)((bl >> 8) & 0xff);
    prefix[6] = (uint8_t)((bl >> 16) & 0xff);
    prefix[7] = (uint8_t)((bl >> 24) & 0xff);
    write_exact(g_out_fd, prefix, 8);
    if (hdr_len) write_exact(g_out_fd, hdr, hdr_len);
    if (body_len) write_exact(g_out_fd, body, body_len);
}

/* ── tiny JSON value extractor for flat request objects ───────────────────── */

static const char *skip_ws(const char *p) {
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    return p;
}

static const char *parse_json_string(const char *p, char **out) {
    if (*p != '"') return NULL;
    p++;
    Buf b;
    buf_init(&b);
    while (*p && *p != '"') {
        if (*p == '\\') {
            p++;
            switch (*p) {
                case '"': buf_putc(&b, '"'); p++; break;
                case '\\': buf_putc(&b, '\\'); p++; break;
                case '/': buf_putc(&b, '/'); p++; break;
                case 'b': buf_putc(&b, '\b'); p++; break;
                case 'f': buf_putc(&b, '\f'); p++; break;
                case 'n': buf_putc(&b, '\n'); p++; break;
                case 'r': buf_putc(&b, '\r'); p++; break;
                case 't': buf_putc(&b, '\t'); p++; break;
                case 'u': {
                    unsigned int cp = 0;
                    for (int i = 0; i < 4; i++) {
                        p++;
                        if (!isxdigit((unsigned char)*p)) { buf_free(&b); return NULL; }
                        cp <<= 4;
                        if (*p >= '0' && *p <= '9') cp |= (unsigned int)(*p - '0');
                        else if (*p >= 'a' && *p <= 'f') cp |= (unsigned int)(*p - 'a' + 10);
                        else cp |= (unsigned int)(*p - 'A' + 10);
                    }
                    p++;
                    if (cp < 0x80) {
                        buf_putc(&b, (char)cp);
                    } else if (cp < 0x800) {
                        buf_putc(&b, (char)(0xc0 | (cp >> 6)));
                        buf_putc(&b, (char)(0x80 | (cp & 0x3f)));
                    } else {
                        buf_putc(&b, (char)(0xe0 | (cp >> 12)));
                        buf_putc(&b, (char)(0x80 | ((cp >> 6) & 0x3f)));
                        buf_putc(&b, (char)(0x80 | (cp & 0x3f)));
                    }
                    break;
                }
                default:
                    buf_free(&b);
                    return NULL;
            }
        } else {
            buf_putc(&b, *p++);
        }
    }
    if (*p != '"') { buf_free(&b); return NULL; }
    if (!b.data) {
        b.data = strdup("");
    }
    if (out) *out = b.data;
    else buf_free(&b);
    return p + 1;
}

static const char *skip_json_value(const char *p);

static const char *skip_json_container(const char *p, char open_ch, char close_ch) {
    if (*p != open_ch) return NULL;
    p = skip_ws(p + 1);
    if (*p == close_ch) return p + 1;
    while (*p) {
        if (open_ch == '{') {
            p = parse_json_string(p, NULL);
            if (!p) return NULL;
            p = skip_ws(p);
            if (*p != ':') return NULL;
            p = skip_ws(p + 1);
        }
        p = skip_json_value(p);
        if (!p) return NULL;
        p = skip_ws(p);
        if (*p == ',') { p = skip_ws(p + 1); continue; }
        if (*p == close_ch) return p + 1;
        return NULL;
    }
    return NULL;
}

static const char *skip_json_value(const char *p) {
    p = skip_ws(p);
    if (*p == '"') return parse_json_string(p, NULL);
    if (*p == '{') return skip_json_container(p, '{', '}');
    if (*p == '[') return skip_json_container(p, '[', ']');
    if (strncmp(p, "true", 4) == 0) return p + 4;
    if (strncmp(p, "false", 5) == 0) return p + 5;
    if (strncmp(p, "null", 4) == 0) return p + 4;
    if (*p == '-' || isdigit((unsigned char)*p)) {
        if (*p == '-') p++;
        while (isdigit((unsigned char)*p)) p++;
        if (*p == '.') { p++; while (isdigit((unsigned char)*p)) p++; }
        if (*p == 'e' || *p == 'E') {
            p++;
            if (*p == '+' || *p == '-') p++;
            while (isdigit((unsigned char)*p)) p++;
        }
        return p;
    }
    return NULL;
}

static const char *json_find_field(const char *obj, const char *wanted) {
    const char *p = skip_ws(obj);
    if (*p != '{') return NULL;
    p = skip_ws(p + 1);
    if (*p == '}') return NULL;
    while (*p) {
        char *key = NULL;
        p = parse_json_string(p, &key);
        if (!p) return NULL;
        p = skip_ws(p);
        if (*p != ':') { free(key); return NULL; }
        p = skip_ws(p + 1);
        if (strcmp(key, wanted) == 0) {
            free(key);
            return p;
        }
        free(key);
        p = skip_json_value(p);
        if (!p) return NULL;
        p = skip_ws(p);
        if (*p == ',') { p = skip_ws(p + 1); continue; }
        return NULL;
    }
    return NULL;
}

static char *json_get_str(const char *obj, const char *key) {
    const char *v = json_find_field(obj, key);
    if (!v || *v != '"') return NULL;
    char *out = NULL;
    if (!parse_json_string(v, &out)) return NULL;
    return out;
}

static bool json_get_i64(const char *obj, const char *key, int64_t *out) {
    const char *v = json_find_field(obj, key);
    if (!v || (*v != '-' && !isdigit((unsigned char)*v))) return false;
    char *end = NULL;
    long long parsed = strtoll(v, &end, 10);
    if (end == v) return false;
    *out = (int64_t)parsed;
    return true;
}

static bool json_get_bool(const char *obj, const char *key, bool *out) {
    const char *v = json_find_field(obj, key);
    if (!v) return false;
    if (strncmp(v, "true", 4) == 0) { *out = true; return true; }
    if (strncmp(v, "false", 5) == 0) { *out = false; return true; }
    return false;
}

typedef struct {
    char **items;
    size_t count;
    bool present;
} StrList;

static void strlist_free(StrList *l) {
    for (size_t i = 0; i < l->count; i++) free(l->items[i]);
    free(l->items);
    l->items = NULL;
    l->count = 0;
    l->present = false;
}

static StrList json_get_str_array(const char *obj, const char *key) {
    StrList res = { NULL, 0, false };
    const char *v = json_find_field(obj, key);
    if (!v || *v != '[') return res;
    res.present = true;
    const char *p = skip_ws(v + 1);
    if (*p == ']') return res;
    size_t cap = 4;
    res.items = malloc(cap * sizeof(char *));
    while (*p) {
        char *s = NULL;
        p = parse_json_string(p, &s);
        if (!p) { strlist_free(&res); return res; }
        if (res.count == cap) {
            cap *= 2;
            res.items = realloc(res.items, cap * sizeof(char *));
        }
        res.items[res.count++] = s;
        p = skip_ws(p);
        if (*p == ',') { p = skip_ws(p + 1); continue; }
        if (*p == ']') break;
        strlist_free(&res);
        return res;
    }
    return res;
}

/* ── stat & version helpers ───────────────────────────────────────────────── */

static uint64_t ts_to_ns(struct timespec ts) {
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static const char *mode_type(mode_t m, bool include_symlink) {
    if (S_ISREG(m)) return "file";
    if (S_ISDIR(m)) return "directory";
    if (include_symlink && S_ISLNK(m)) return "symlink";
    return "other";
}

static void format_version(const struct stat *st, char *out, size_t cap) {
    snprintf(
        out, cap, "%llu:%llu:%lld:%llu:%llu",
        (unsigned long long)st->st_dev,
        (unsigned long long)st->st_ino,
        (long long)st->st_size,
        (unsigned long long)ts_to_ns(st->st_mtim),
        (unsigned long long)ts_to_ns(st->st_ctim)
    );
}

static void append_stat_json(Buf *b, const struct stat *st, bool include_symlink) {
    char ver[128];
    format_version(st, ver, sizeof(ver));
    buf_puts(b, "{\"type\":");
    buf_put_json_str(b, mode_type(st->st_mode, include_symlink));
    buf_puts(b, ",\"version\":");
    buf_put_json_str(b, ver);
    buf_puts(b, ",\"dev\":\"");
    buf_put_u64(b, (uint64_t)st->st_dev);
    buf_puts(b, "\",\"ino\":\"");
    buf_put_u64(b, (uint64_t)st->st_ino);
    buf_puts(b, "\",\"size\":");
    buf_put_i64(b, (int64_t)st->st_size);
    buf_puts(b, ",\"mode\":");
    buf_put_u64(b, (uint64_t)st->st_mode);
    buf_puts(b, ",\"mtimeNs\":\"");
    buf_put_u64(b, ts_to_ns(st->st_mtim));
    buf_puts(b, "\",\"ctimeNs\":\"");
    buf_put_u64(b, ts_to_ns(st->st_ctim));
    buf_puts(b, "\",\"atimeNs\":\"");
    buf_put_u64(b, ts_to_ns(st->st_atim));
    buf_puts(b, "\",\"nlink\":");
    buf_put_u64(b, (uint64_t)st->st_nlink);
    buf_putc(b, '}');
}

static const char *errno_code(int e) {
    switch (e) {
        case ENOENT: return "ENOENT";
        case ENOTDIR: return "ENOTDIR";
        case EACCES: return "EACCES";
        case EPERM: return "EPERM";
        case EISDIR: return "EISDIR";
        case EEXIST: return "EEXIST";
        case EXDEV: return "EXDEV";
        case ENOTEMPTY: return "ENOTEMPTY";
        case EROFS: return "EROFS";
        case ENOSPC: return "ENOSPC";
        case EINVAL: return "EINVAL";
        case ELOOP: return "ELOOP";
        default: return "EIO";
    }
}

static void send_ok(int64_t id, const char *fields_json, const void *body, size_t body_len) {
    Buf b;
    buf_init(&b);
    buf_puts(&b, "{\"id\":");
    buf_put_i64(&b, id);
    buf_puts(&b, ",\"ok\":true");
    if (fields_json && fields_json[0]) {
        buf_putc(&b, ',');
        buf_puts(&b, fields_json);
    }
    buf_putc(&b, '}');
    send_frame(b.data, b.len, body, body_len);
    buf_free(&b);
}

static void send_err(int64_t id, const char *code, int errnum, const char *msg) {
    Buf b;
    buf_init(&b);
    buf_puts(&b, "{\"id\":");
    buf_put_i64(&b, id);
    buf_puts(&b, ",\"ok\":false,\"code\":");
    buf_put_json_str(&b, code);
    buf_puts(&b, ",\"errno\":");
    buf_put_i64(&b, errnum);
    buf_puts(&b, ",\"message\":");
    buf_put_json_str(&b, msg);
    buf_putc(&b, '}');
    send_frame(b.data, b.len, NULL, 0);
    buf_free(&b);
}

static void send_errno(int64_t id, int errnum, const char *op, const char *path) {
    char msg[512];
    snprintf(msg, sizeof(msg), "%s '%s': %s", op, path ? path : "", strerror(errnum));
    send_err(id, errno_code(errnum), errnum, msg);
}

/* ── path normalization & resolution ──────────────────────────────────────── */

static bool normalize_abs(const char *path, const char *cwd, char *out, size_t cap) {
    char joined[PATH_MAX * 2];
    if (path[0] == '/') {
        snprintf(joined, sizeof(joined), "%s", path);
    } else {
        const char *base = (cwd && cwd[0] == '/') ? cwd : "/";
        snprintf(joined, sizeof(joined), "%s/%s", base, path);
    }
    const char *segs[512];
    size_t lens[512];
    int depth = 0;
    const char *p = joined;
    while (*p) {
        while (*p == '/') p++;
        if (!*p) break;
        const char *start = p;
        while (*p && *p != '/') p++;
        size_t len = (size_t)(p - start);
        if (len == 1 && start[0] == '.') continue;
        if (len == 2 && start[0] == '.' && start[1] == '.') {
            if (depth > 0) depth--;
            continue;
        }
        if (depth < 512) {
            segs[depth] = start;
            lens[depth] = len;
            depth++;
        }
    }
    if (depth == 0) {
        if (cap < 2) return false;
        out[0] = '/';
        out[1] = '\0';
        return true;
    }
    size_t pos = 0;
    for (int i = 0; i < depth; i++) {
        if (pos + 1 + lens[i] >= cap) return false;
        out[pos++] = '/';
        memcpy(out + pos, segs[i], lens[i]);
        pos += lens[i];
    }
    out[pos] = '\0';
    return true;
}

/* Canonicalize the longest existing prefix via realpath() and reattach missing leaf segments. */
static bool resolve_canonical(const char *path, const char *cwd, char *out, size_t cap) {
    char norm[PATH_MAX];
    if (!normalize_abs(path, cwd, norm, sizeof(norm))) return false;
    char real[PATH_MAX];
    if (realpath(norm, real) != NULL) {
        snprintf(out, cap, "%s", real);
        return true;
    }
    char prefix[PATH_MAX];
    snprintf(prefix, sizeof(prefix), "%s", norm);
    const char *tails[256];
    char tail_buf[PATH_MAX];
    size_t tail_used = 0;
    int tail_count = 0;
    while (true) {
        char *slash = strrchr(prefix, '/');
        if (!slash) break;
        const char *seg = slash + 1;
        size_t slen = strlen(seg);
        if (slen > 0 && tail_count < 256 && tail_used + slen + 1 < sizeof(tail_buf)) {
            char *dst = tail_buf + tail_used;
            memcpy(dst, seg, slen + 1);
            tail_used += slen + 1;
            tails[tail_count++] = dst;
        }
        if (slash == prefix) {
            prefix[1] = '\0';
            if (realpath(prefix, real) == NULL) strcpy(real, "/");
            break;
        }
        *slash = '\0';
        if (realpath(prefix, real) != NULL) break;
    }
    size_t pos = (size_t)snprintf(out, cap, "%s", real);
    for (int i = tail_count - 1; i >= 0; i--) {
        if (pos > 1 || out[0] != '/') {
            if (pos + 1 >= cap) return false;
            out[pos++] = '/';
        }
        size_t slen = strlen(tails[i]);
        if (pos + slen >= cap) return false;
        memcpy(out + pos, tails[i], slen);
        pos += slen;
    }
    out[pos] = '\0';
    return true;
}

static bool split_parent_leaf(const char *abs_path, char *parent, size_t pcap, char *leaf, size_t lcap) {
    const char *slash = strrchr(abs_path, '/');
    if (!slash || slash[1] == '\0') return false;
    if (slash == abs_path) {
        snprintf(parent, pcap, "/");
    } else {
        size_t plen = (size_t)(slash - abs_path);
        if (plen >= pcap) return false;
        memcpy(parent, abs_path, plen);
        parent[plen] = '\0';
    }
    snprintf(leaf, lcap, "%s", slash + 1);
    return true;
}

static int mkdir_p(const char *path, mode_t mode) {
    char tmp[PATH_MAX];
    if (!normalize_abs(path, "/", tmp, sizeof(tmp))) {
        errno = ENAMETOOLONG;
        return -1;
    }
    if (strcmp(tmp, "/") == 0) return 0;
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(tmp, mode) < 0 && errno != EEXIST) return -1;
            *p = '/';
        }
    }
    if (mkdir(tmp, mode) < 0 && errno != EEXIST) return -1;
    return 0;
}

static bool path_under_root(const char *path, const char *root, const char **rel_out) {
    size_t rlen = strlen(root);
    while (rlen > 1 && root[rlen - 1] == '/') rlen--;
    if (rlen == 1 && root[0] == '/') {
        if (rel_out) *rel_out = path[1] ? path + 1 : ".";
        return path[0] == '/';
    }
    if (strncmp(path, root, rlen) != 0) return false;
    if (path[rlen] == '\0') {
        if (rel_out) *rel_out = ".";
        return true;
    }
    if (path[rlen] == '/') {
        if (rel_out) *rel_out = path + rlen + 1;
        return true;
    }
    return false;
}

/*
 * Open target's parent directory using openat2(RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS)
 * anchored at a matching allowedRoot. Returns >= 0 fd on success, -1 with errno set on failure
 * (EACCES when outside allowedRoots or symlink escape detected via EXDEV).
 */
static int open_confined_parent(
    const char *raw_path,
    const StrList *allowed,
    bool mkdirp_flag,
    char *leaf_out,
    size_t leaf_cap
) {
    char norm[PATH_MAX];
    if (!normalize_abs(raw_path, "/", norm, sizeof(norm))) {
        errno = ENAMETOOLONG;
        return -1;
    }
    char parent[PATH_MAX];
    if (!split_parent_leaf(norm, parent, sizeof(parent), leaf_out, leaf_cap)) {
        errno = EINVAL;
        return -1;
    }
    if (!allowed || !allowed->present) {
        if (mkdirp_flag && mkdir_p(parent, 0755) < 0) return -1;
        return open(parent, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    }
    if (allowed->count == 0) {
        errno = EACCES;
        return -1;
    }

    char canon_target[PATH_MAX];
    if (!resolve_canonical(norm, "/", canon_target, sizeof(canon_target))) {
        errno = EACCES;
        return -1;
    }
    char canon_parent[PATH_MAX];
    char canon_leaf[NAME_MAX + 1];
    if (!split_parent_leaf(canon_target, canon_parent, sizeof(canon_parent), canon_leaf, sizeof(canon_leaf))) {
        errno = EACCES;
        return -1;
    }

    for (size_t i = 0; i < allowed->count; i++) {
        char canon_root[PATH_MAX];
        if (!resolve_canonical(allowed->items[i], "/", canon_root, sizeof(canon_root))) continue;
        const char *rel_parent = NULL;
        if (!path_under_root(canon_parent, canon_root, &rel_parent)) continue;

        int root_fd = open(canon_root, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        if (root_fd < 0) continue;

        if (mkdirp_flag && strcmp(rel_parent, ".") != 0) {
            /* Create each missing segment beneath root_fd using openat2 + mkdirat. */
            char segbuf[PATH_MAX];
            snprintf(segbuf, sizeof(segbuf), "%s", rel_parent);
            int cur_fd = dup(root_fd);
            char *save = NULL;
            char *tok = strtok_r(segbuf, "/", &save);
            bool ok = (cur_fd >= 0);
            while (ok && tok) {
                int next_fd = sys_openat2(
                    cur_fd, tok,
                    O_RDONLY | O_DIRECTORY | O_CLOEXEC, 0,
                    RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS
                );
                if (next_fd < 0 && errno == ENOENT) {
                    if (mkdirat(cur_fd, tok, 0755) < 0 && errno != EEXIST) {
                        ok = false;
                        break;
                    }
                    next_fd = sys_openat2(
                        cur_fd, tok,
                        O_RDONLY | O_DIRECTORY | O_CLOEXEC, 0,
                        RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS
                    );
                }
                if (next_fd < 0) {
                    ok = false;
                    break;
                }
                close(cur_fd);
                cur_fd = next_fd;
                tok = strtok_r(NULL, "/", &save);
            }
            close(root_fd);
            if (ok) {
                snprintf(leaf_out, leaf_cap, "%s", canon_leaf);
                return cur_fd;
            }
            if (cur_fd >= 0) close(cur_fd);
            if (errno == EXDEV) errno = EACCES;
            return -1;
        }

        int pfd = sys_openat2(
            root_fd, rel_parent,
            O_RDONLY | O_DIRECTORY | O_CLOEXEC, 0,
            RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS
        );
        int saved = errno;
        close(root_fd);
        if (pfd >= 0) {
            snprintf(leaf_out, leaf_cap, "%s", canon_leaf);
            return pfd;
        }
        errno = (saved == EXDEV) ? EACCES : saved;
        return -1;
    }

    errno = EACCES;
    return -1;
}

/* ── directory listing sort ───────────────────────────────────────────────── */

typedef struct {
    char *name;
    struct stat st;
    struct stat lst;
    bool has_st;
    bool has_lst;
} DirRow;

static int cmp_dir_row(const void *a, const void *b) {
    const DirRow *ra = (const DirRow *)a;
    const DirRow *rb = (const DirRow *)b;
    return strcmp(ra->name, rb->name);
}

/* ── recursive rm ─────────────────────────────────────────────────────────── */

static int rm_recursive(const char *path) {
    struct stat st;
    if (lstat(path, &st) < 0) return -1;
    if (!S_ISDIR(st.st_mode)) return unlink(path);
    DIR *d = opendir(path);
    if (!d) return -1;
    struct dirent *ent;
    int rc = 0;
    while ((ent = readdir(d)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
        char child[PATH_MAX];
        snprintf(child, sizeof(child), "%s/%s", path, ent->d_name);
        if (rm_recursive(child) < 0) { rc = -1; break; }
    }
    closedir(d);
    if (rc < 0) return -1;
    return rmdir(path);
}

/* ── inotify watch table ──────────────────────────────────────────────────── */

#define MAX_WATCHES 256

typedef struct {
    int wd;
    int watch_id;
} WatchEntry;

static int g_inotify_fd = -1;
static int g_next_watch_id = 1;
static WatchEntry g_watches[MAX_WATCHES];
static size_t g_watch_count = 0;
static uint64_t g_tmp_seq = 1;

static int watch_id_for_wd(int wd) {
    for (size_t i = 0; i < g_watch_count; i++) {
        if (g_watches[i].wd == wd) return g_watches[i].watch_id;
    }
    return -1;
}

static void drain_inotify(void) {
    if (g_inotify_fd < 0) return;
    _Alignas(struct inotify_event) char buf[8192];
    for (;;) {
        ssize_t n = read(g_inotify_fd, buf, sizeof(buf));
        if (n <= 0) break;
        ssize_t off = 0;
        while (off < n) {
            const struct inotify_event *ev = (const struct inotify_event *)(buf + off);
            int wid = watch_id_for_wd(ev->wd);
            if (wid > 0) {
                Buf msg;
                buf_init(&msg);
                buf_puts(&msg, "{\"event\":\"watch\",\"watchId\":");
                buf_put_i64(&msg, wid);
                buf_puts(&msg, ",\"mask\":");
                buf_put_u64(&msg, ev->mask);
                if (ev->len > 0 && ev->name[0]) {
                    buf_puts(&msg, ",\"name\":");
                    buf_put_json_str(&msg, ev->name);
                }
                buf_putc(&msg, '}');
                send_frame(msg.data, msg.len, NULL, 0);
                buf_free(&msg);
            }
            off += (ssize_t)(sizeof(struct inotify_event) + ev->len);
        }
    }
}

/* ── RPC handlers ─────────────────────────────────────────────────────────── */

static void handle_ping(int64_t id) {
    long rss_pages = 0;
    FILE *f = fopen("/proc/self/statm", "r");
    if (f) {
        long size_pages = 0;
        if (fscanf(f, "%ld %ld", &size_pages, &rss_pages) != 2) rss_pages = 0;
        fclose(f);
    }
    long page_kb = sysconf(_SC_PAGESIZE) / 1024;
    if (page_kb <= 0) page_kb = 4;
    Buf b;
    buf_init(&b);
    buf_puts(&b, "\"pid\":");
    buf_put_i64(&b, (int64_t)getpid());
    buf_puts(&b, ",\"rssKb\":");
    buf_put_i64(&b, (int64_t)(rss_pages * page_kb));
    send_ok(id, b.data, NULL, 0);
    buf_free(&b);
}

static void handle_resolve(int64_t id, const char *hdr) {
    char *path = json_get_str(hdr, "path");
    char *cwd = json_get_str(hdr, "cwd");
    if (!path) { send_err(id, "EINVAL", EINVAL, "resolve requires path"); free(cwd); return; }
    char resolved[PATH_MAX];
    if (!resolve_canonical(path, cwd, resolved, sizeof(resolved))) {
        send_err(id, "ENAMETOOLONG", ENAMETOOLONG, "path too long");
        free(path); free(cwd); return;
    }
    struct stat st;
    bool exists = (stat(resolved, &st) == 0);
    Buf b;
    buf_init(&b);
    buf_puts(&b, "\"targetKey\":");
    buf_put_json_str(&b, resolved);
    buf_puts(&b, ",\"exists\":");
    buf_puts(&b, exists ? "true" : "false");
    if (exists) {
        buf_puts(&b, ",\"stat\":");
        append_stat_json(&b, &st, false);
    }
    send_ok(id, b.data, NULL, 0);
    buf_free(&b);
    free(path);
    free(cwd);
}

static void handle_stat(int64_t id, const char *hdr, bool is_lstat) {
    char *path = json_get_str(hdr, "path");
    if (!path) { send_err(id, "EINVAL", EINVAL, "stat requires path"); return; }
    struct stat st;
    int rc = is_lstat ? lstat(path, &st) : stat(path, &st);
    if (rc < 0) {
        if (errno == ENOENT || errno == ENOTDIR) {
            send_ok(id, "\"exists\":false", NULL, 0);
        } else {
            send_errno(id, errno, is_lstat ? "lstat" : "stat", path);
        }
        free(path);
        return;
    }
    Buf b;
    buf_init(&b);
    buf_puts(&b, "\"exists\":true,\"stat\":");
    append_stat_json(&b, &st, is_lstat);
    send_ok(id, b.data, NULL, 0);
    buf_free(&b);
    free(path);
}

static void handle_list(int64_t id, const char *hdr) {
    char *path = json_get_str(hdr, "path");
    if (!path) { send_err(id, "EINVAL", EINVAL, "list requires path"); return; }
    char dir_canon[PATH_MAX];
    if (realpath(path, dir_canon) == NULL) {
        send_errno(id, errno, "list", path);
        free(path);
        return;
    }
    DIR *d = opendir(dir_canon);
    if (!d) {
        send_errno(id, errno, "opendir", dir_canon);
        free(path);
        return;
    }
    size_t cap = 64, count = 0;
    DirRow *rows = malloc(cap * sizeof(DirRow));
    struct dirent *ent;
    int dirfd_num = dirfd(d);
    while ((ent = readdir(d)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
        if (count == cap) {
            cap *= 2;
            rows = realloc(rows, cap * sizeof(DirRow));
        }
        DirRow *r = &rows[count++];
        r->name = strdup(ent->d_name);
        r->has_lst = (fstatat(dirfd_num, ent->d_name, &r->lst, AT_SYMLINK_NOFOLLOW) == 0);
        r->has_st = (fstatat(dirfd_num, ent->d_name, &r->st, 0) == 0);
    }
    closedir(d);
    if (count > 1) qsort(rows, count, sizeof(DirRow), cmp_dir_row);

    Buf b;
    buf_init(&b);
    buf_puts(&b, "\"entries\":[");
    for (size_t i = 0; i < count; i++) {
        if (i > 0) buf_putc(&b, ',');
        DirRow *r = &rows[i];
        char child_path[PATH_MAX];
        if (strcmp(dir_canon, "/") == 0) snprintf(child_path, sizeof(child_path), "/%s", r->name);
        else snprintf(child_path, sizeof(child_path), "%s/%s", dir_canon, r->name);
        char child_key[PATH_MAX];
        if (!resolve_canonical(child_path, "/", child_key, sizeof(child_key))) {
            snprintf(child_key, sizeof(child_key), "%s", child_path);
        }
        buf_puts(&b, "{\"name\":");
        buf_put_json_str(&b, r->name);
        buf_puts(&b, ",\"targetKey\":");
        buf_put_json_str(&b, child_key);
        buf_puts(&b, ",\"ltype\":");
        buf_put_json_str(&b, r->has_lst ? mode_type(r->lst.st_mode, true) : "other");
        if (r->has_st) {
            buf_puts(&b, ",\"stat\":");
            append_stat_json(&b, &r->st, false);
        } else if (r->has_lst) {
            buf_puts(&b, ",\"stat\":");
            append_stat_json(&b, &r->lst, false);
        }
        buf_putc(&b, '}');
        free(r->name);
    }
    buf_putc(&b, ']');
    free(rows);
    send_ok(id, b.data, NULL, 0);
    buf_free(&b);
    free(path);
}

static void handle_read(int64_t id, const char *hdr) {
    char *path = json_get_str(hdr, "path");
    if (!path) { send_err(id, "EINVAL", EINVAL, "read requires path"); return; }
    int64_t offset = 0, length = -1, max_bytes = -1;
    json_get_i64(hdr, "offset", &offset);
    json_get_i64(hdr, "length", &length);
    json_get_i64(hdr, "maxBytes", &max_bytes);
    if (offset < 0) offset = 0;

    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        send_errno(id, errno, "open", path);
        free(path);
        return;
    }
    struct stat st;
    if (fstat(fd, &st) < 0) {
        int e = errno;
        close(fd);
        send_errno(id, e, "fstat", path);
        free(path);
        return;
    }
    if (S_ISDIR(st.st_mode)) {
        close(fd);
        send_errno(id, EISDIR, "read", path);
        free(path);
        return;
    }
    if (max_bytes >= 0 && st.st_size > max_bytes) {
        close(fd);
        send_err(id, "FS_TOO_LARGE", EFBIG, "file exceeds maxBytes");
        free(path);
        return;
    }
    int64_t avail = st.st_size > offset ? (st.st_size - offset) : 0;
    int64_t to_read = (length >= 0 && length < avail) ? length : avail;
    if (max_bytes >= 0 && to_read > max_bytes) to_read = max_bytes;

    if (to_read > (4 << 20)) {
        close(fd);
        free(path);
        send_err(id, "EFBIG", EFBIG, "read exceeds chunk size");
        return;
    }
    uint8_t *data = to_read > 0 ? malloc((size_t)to_read) : NULL;
    size_t got = 0;
    if (to_read > 0 && !data) {
        close(fd);
        send_err(id, "ENOMEM", ENOMEM, "out of memory");
        free(path);
        return;
    }
    if (offset > 0 && lseek(fd, (off_t)offset, SEEK_SET) < 0) {
        int e = errno;
        free(data);
        close(fd);
        send_errno(id, e, "lseek", path);
        free(path);
        return;
    }
    while (got < (size_t)to_read) {
        ssize_t r = read(fd, data + got, (size_t)to_read - got);
        if (r == 0) break;
        if (r < 0) {
            if (errno == EINTR) continue;
            int e = errno;
            free(data);
            close(fd);
            send_errno(id, e, "read", path);
            free(path);
            return;
        }
        got += (size_t)r;
    }
    close(fd);

    Buf b;
    buf_init(&b);
    buf_puts(&b, "\"stat\":");
    append_stat_json(&b, &st, false);
    send_ok(id, b.data, data, got);
    buf_free(&b);
    free(data);
    free(path);
}

#define MAX_WRITE_SESSIONS 32

typedef struct {
    int write_id;
    char *expected_version;
    int pfd;
    int tfd;
    bool existed;
    bool create_only;
    char *path;
    char leaf[NAME_MAX + 1];
    char tmpname[64];
} WriteSession;

static WriteSession g_writes[MAX_WRITE_SESSIONS];
static int g_next_write_id = 1;

static WriteSession *find_write_session(int wid) {
    if (wid <= 0) return NULL;
    for (size_t i = 0; i < MAX_WRITE_SESSIONS; i++) {
        if (g_writes[i].write_id == wid) return &g_writes[i];
    }
    return NULL;
}

static void abort_write_session(WriteSession *ws) {
    if (!ws || ws->write_id <= 0) return;
    if (ws->tfd >= 0) close(ws->tfd);
    if (ws->pfd >= 0) {
        unlinkat(ws->pfd, ws->tmpname, 0);
        close(ws->pfd);
    }
    free(ws->expected_version);
    free(ws->path);
    memset(ws, 0, sizeof(*ws));
    ws->pfd = -1;
    ws->tfd = -1;
}

static void abort_all_write_sessions(void) {
    for (size_t i = 0; i < MAX_WRITE_SESSIONS; i++) {
        if (g_writes[i].write_id > 0) abort_write_session(&g_writes[i]);
    }
}

static bool prepare_atomic_write(
    int64_t id,
    const char *hdr,
    int *pfd_out,
    int *tfd_out,
    bool *existed_out,
    bool *create_only_out,
    char **path_out,
    char *leaf_out,
    size_t leaf_cap,
    char *tmpname_out,
    size_t tmpname_cap
) {
    char *path = json_get_str(hdr, "path");
    if (!path) { send_err(id, "EINVAL", EINVAL, "writeAtomic requires path"); return false; }
    int64_t mode_val = 0644;
    json_get_i64(hdr, "mode", &mode_val);
    bool mkdirp = true;
    json_get_bool(hdr, "mkdirp", &mkdirp);
    char *exp_kind = json_get_str(hdr, "expectedKind");
    char *exp_ver = json_get_str(hdr, "expectedVersion");
    StrList allowed = json_get_str_array(hdr, "allowedRoots");
    bool ok = false;

    int pfd = open_confined_parent(path, &allowed, mkdirp, leaf_out, leaf_cap);
    if (pfd < 0) {
        int e = errno;
        if (allowed.present && (e == EACCES || e == EXDEV)) {
            send_err(id, "FS_SANDBOX_DENIED", EACCES, "path outside allowed roots");
        } else {
            send_errno(id, e, "writeAtomic", path);
        }
        goto cleanup;
    }

    struct stat existing;
    bool existed = (fstatat(pfd, leaf_out, &existing, AT_SYMLINK_NOFOLLOW) == 0);
    if (existed && S_ISDIR(existing.st_mode)) {
        close(pfd);
        send_errno(id, EISDIR, "writeAtomic", path);
        goto cleanup;
    }
    /* Reject writing through a symlink that points outside allowedRoots. */
    if (existed && S_ISLNK(existing.st_mode) && allowed.present) {
        close(pfd);
        send_err(id, "FS_SANDBOX_DENIED", EACCES, "cannot write through symlink under sandbox confinement");
        goto cleanup;
    }

    bool create_only = (exp_kind && strcmp(exp_kind, "createIfAbsent") == 0);
    if (create_only) {
        if (existed) {
            close(pfd);
            send_err(id, "FS_ALREADY_EXISTS", EEXIST, "file already exists");
            goto cleanup;
        }
    } else if (exp_kind && strcmp(exp_kind, "replaceIfVersion") == 0) {
        if (!existed) {
            close(pfd);
            send_err(id, "FS_STALE_VERSION", ENOENT, "expected file no longer exists");
            goto cleanup;
        }
        char cur_ver[128];
        format_version(&existing, cur_ver, sizeof(cur_ver));
        if (!exp_ver || strcmp(cur_ver, exp_ver) != 0) {
            close(pfd);
            send_err(id, "FS_STALE_VERSION", EAGAIN, "file version changed before write");
            goto cleanup;
        }
    }

    snprintf(tmpname_out, tmpname_cap, ".dsh-tmp-%d-%llu", (int)getpid(), (unsigned long long)(g_tmp_seq++));
    int tfd = openat(pfd, tmpname_out, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, (mode_t)(mode_val & 07777));
    if (tfd < 0) {
        int e = errno;
        close(pfd);
        send_errno(id, e, "openat(tmp)", path);
        goto cleanup;
    }

    *pfd_out = pfd;
    *tfd_out = tfd;
    *existed_out = existed;
    *create_only_out = create_only;
    *path_out = path;
    path = NULL;
    ok = true;

cleanup:
    free(path);
    free(exp_kind);
    free(exp_ver);
    strlist_free(&allowed);
    return ok;
}

static void finish_atomic_write(
    int64_t id,
    int pfd,
    int tfd,
    bool existed,
    bool create_only,
    const char *path,
    const char *leaf,
    const char *tmpname
) {
    fsync(tfd);
    close(tfd);

    if (create_only) {
        if (linkat(pfd, tmpname, pfd, leaf, 0) < 0) {
            int e = errno;
            unlinkat(pfd, tmpname, 0);
            close(pfd);
            if (e == EEXIST) send_err(id, "FS_ALREADY_EXISTS", EEXIST, "file already exists");
            else send_errno(id, e, "linkat", path);
            return;
        }
        unlinkat(pfd, tmpname, 0);
    } else {
        if (renameat(pfd, tmpname, pfd, leaf) < 0) {
            int e = errno;
            unlinkat(pfd, tmpname, 0);
            close(pfd);
            send_errno(id, e, "renameat", path);
            return;
        }
    }
    fsync(pfd);

    struct stat final_st;
    if (fstatat(pfd, leaf, &final_st, AT_SYMLINK_NOFOLLOW) < 0) {
        int e = errno;
        close(pfd);
        send_errno(id, e, "fstatat", path);
        return;
    }
    close(pfd);

    Buf b;
    buf_init(&b);
    buf_puts(&b, "\"operation\":");
    buf_put_json_str(&b, existed ? "update" : "create");
    buf_puts(&b, ",\"stat\":");
    append_stat_json(&b, &final_st, false);
    send_ok(id, b.data, NULL, 0);
    buf_free(&b);
}

static void handle_write_atomic(int64_t id, const char *hdr, const uint8_t *body, size_t body_len) {
    int pfd = -1, tfd = -1;
    bool existed = false, create_only = false;
    char *path = NULL;
    char leaf[NAME_MAX + 1];
    char tmpname[64];

    if (!prepare_atomic_write(id, hdr, &pfd, &tfd, &existed, &create_only, &path, leaf, sizeof(leaf), tmpname, sizeof(tmpname))) {
        return;
    }
    if (body_len > 0 && !write_exact(tfd, body, body_len)) {
        int e = errno;
        close(tfd);
        unlinkat(pfd, tmpname, 0);
        close(pfd);
        send_errno(id, e, "write", path);
        free(path);
        return;
    }
    finish_atomic_write(id, pfd, tfd, existed, create_only, path, leaf, tmpname);
    free(path);
}

static void handle_write_begin(int64_t id, const char *hdr) {
    WriteSession *slot = NULL;
    for (size_t i = 0; i < MAX_WRITE_SESSIONS; i++) {
        if (g_writes[i].write_id <= 0) {
            slot = &g_writes[i];
            break;
        }
    }
    if (!slot) {
        send_err(id, "ENOSPC", ENOSPC, "too many concurrent chunked writes");
        return;
    }

    int pfd = -1, tfd = -1;
    bool existed = false, create_only = false;
    char *path = NULL;
    char leaf[NAME_MAX + 1];
    char tmpname[64];

    if (!prepare_atomic_write(id, hdr, &pfd, &tfd, &existed, &create_only, &path, leaf, sizeof(leaf), tmpname, sizeof(tmpname))) {
        return;
    }

    int wid = g_next_write_id++;
    if (g_next_write_id <= 0) g_next_write_id = 1;
    char *kind = json_get_str(hdr, "expectedKind");
    if (kind && strcmp(kind, "replaceIfVersion") == 0)
        slot->expected_version = json_get_str(hdr, "expectedVersion");
    free(kind);
    slot->write_id = wid;
    slot->pfd = pfd;
    slot->tfd = tfd;
    slot->existed = existed;
    slot->create_only = create_only;
    slot->path = path;
    snprintf(slot->leaf, sizeof(slot->leaf), "%s", leaf);
    snprintf(slot->tmpname, sizeof(slot->tmpname), "%s", tmpname);

    Buf b;
    buf_init(&b);
    buf_puts(&b, "\"writeId\":");
    buf_put_i64(&b, wid);
    send_ok(id, b.data, NULL, 0);
    buf_free(&b);
}

static void handle_write_chunk(int64_t id, const char *hdr, const uint8_t *body, size_t body_len) {
    int64_t wid = 0;
    if (!json_get_i64(hdr, "writeId", &wid)) {
        send_err(id, "EINVAL", EINVAL, "writeChunk requires writeId");
        return;
    }
    WriteSession *ws = find_write_session((int)wid);
    if (!ws) {
        send_err(id, "EINVAL", EINVAL, "unknown writeId");
        return;
    }
    if (body_len > 0 && !write_exact(ws->tfd, body, body_len)) {
        int e = errno;
        char *path_copy = strdup(ws->path ? ws->path : "");
        abort_write_session(ws);
        send_errno(id, e, "write", path_copy);
        free(path_copy);
        return;
    }
    send_ok(id, "", NULL, 0);
}

static void handle_write_commit(int64_t id, const char *hdr) {
    int64_t wid = 0;
    if (!json_get_i64(hdr, "writeId", &wid)) {
        send_err(id, "EINVAL", EINVAL, "writeCommit requires writeId");
        return;
    }
    WriteSession *ws = find_write_session((int)wid);
    if (!ws) {
        send_err(id, "EINVAL", EINVAL, "unknown writeId");
        return;
    }
    if (ws->expected_version) {
        struct stat current;
        char version[128] = "";
        if (fstatat(ws->pfd, ws->leaf, &current, AT_SYMLINK_NOFOLLOW) == 0)
            format_version(&current, version, sizeof(version));
        if (strcmp(version, ws->expected_version) != 0) {
            abort_write_session(ws);
            send_err(id, "FS_STALE_VERSION", EAGAIN, "file changed during chunked write");
            return;
        }
    }
    finish_atomic_write(id, ws->pfd, ws->tfd, ws->existed, ws->create_only, ws->path, ws->leaf, ws->tmpname);
    free(ws->expected_version);
    free(ws->path);
    memset(ws, 0, sizeof(*ws));
}

static void handle_write_abort(int64_t id, const char *hdr) {
    int64_t wid = 0;
    if (!json_get_i64(hdr, "writeId", &wid)) {
        send_err(id, "EINVAL", EINVAL, "writeAbort requires writeId");
        return;
    }
    WriteSession *ws = find_write_session((int)wid);
    if (ws) abort_write_session(ws);
    send_ok(id, "", NULL, 0);
}

static void handle_write_range(int64_t id, const char *hdr, const uint8_t *body, size_t body_len, bool append) {
    char *path = json_get_str(hdr, "path");
    if (!path) { send_err(id, "EINVAL", EINVAL, "write requires path"); return; }
    int64_t offset = 0;
    if (!append && (!json_get_i64(hdr, "offset", &offset) || offset < 0)) {
        send_err(id, "EINVAL", EINVAL, "writeAt requires a nonnegative offset");
        free(path);
        return;
    }
    int64_t mode_val = 0644;
    json_get_i64(hdr, "mode", &mode_val);
    int fd = open(path, O_WRONLY | O_CLOEXEC | (append ? O_CREAT | O_APPEND : 0), (mode_t)(mode_val & 07777));
    if (fd < 0) { send_errno(id, errno, "open", path); free(path); return; }
    if ((!append && lseek(fd, (off_t)offset, SEEK_SET) < 0) || !write_exact(fd, body, body_len)) {
        int e = errno;
        close(fd);
        send_errno(id, e, "write", path);
        free(path);
        return;
    }
    struct stat st;
    fstat(fd, &st);
    close(fd);
    Buf b;
    buf_init(&b);
    buf_puts(&b, "\"stat\":");
    append_stat_json(&b, &st, false);
    send_ok(id, b.data, NULL, 0);
    buf_free(&b);
    free(path);
}

static void handle_mkdir(int64_t id, const char *hdr) {
    char *path = json_get_str(hdr, "path");
    if (!path) { send_err(id, "EINVAL", EINVAL, "mkdir requires path"); return; }
    bool recursive = false;
    json_get_bool(hdr, "recursive", &recursive);
    int64_t mode_val = 0755;
    json_get_i64(hdr, "mode", &mode_val);
    int rc = recursive ? mkdir_p(path, (mode_t)(mode_val & 07777)) : mkdir(path, (mode_t)(mode_val & 07777));
    if (rc < 0) send_errno(id, errno, "mkdir", path);
    else send_ok(id, "", NULL, 0);
    free(path);
}

static void handle_mkdtemp(int64_t id, const char *hdr) {
    char *prefix = json_get_str(hdr, "prefix");
    if (!prefix) { send_err(id, "EINVAL", EINVAL, "mkdtemp requires prefix"); return; }
    char tmpl[PATH_MAX];
    snprintf(tmpl, sizeof(tmpl), "%sXXXXXX", prefix);
    char parent[PATH_MAX], leaf[NAME_MAX + 1];
    if (split_parent_leaf(tmpl, parent, sizeof(parent), leaf, sizeof(leaf))) {
        mkdir_p(parent, 0755);
    }
    char *created = mkdtemp(tmpl);
    if (!created) {
        send_errno(id, errno, "mkdtemp", prefix);
    } else {
        Buf b;
        buf_init(&b);
        buf_puts(&b, "\"path\":");
        buf_put_json_str(&b, created);
        send_ok(id, b.data, NULL, 0);
        buf_free(&b);
    }
    free(prefix);
}

static void handle_unlink(int64_t id, const char *hdr) {
    char *path = json_get_str(hdr, "path");
    if (!path) { send_err(id, "EINVAL", EINVAL, "unlink requires path"); return; }
    char *exp_ver = json_get_str(hdr, "expectedVersion");
    StrList allowed = json_get_str_array(hdr, "allowedRoots");
    char leaf[NAME_MAX + 1];
    int pfd = open_confined_parent(path, &allowed, false, leaf, sizeof(leaf));
    if (pfd < 0) {
        int e = errno;
        if (allowed.present && (e == EACCES || e == EXDEV)) {
            send_err(id, "FS_SANDBOX_DENIED", EACCES, "path outside allowed roots");
        } else {
            send_errno(id, e, "unlink", path);
        }
        goto done;
    }
    if (exp_ver) {
        struct stat st;
        if (fstatat(pfd, leaf, &st, AT_SYMLINK_NOFOLLOW) < 0) {
            int e = errno;
            close(pfd);
            if (e == ENOENT) send_err(id, "FS_STALE_VERSION", ENOENT, "file already removed");
            else send_errno(id, e, "fstatat", path);
            goto done;
        }
        char cur_ver[128];
        format_version(&st, cur_ver, sizeof(cur_ver));
        if (strcmp(cur_ver, exp_ver) != 0) {
            close(pfd);
            send_err(id, "FS_STALE_VERSION", EAGAIN, "file version changed before unlink");
            goto done;
        }
    }
    if (unlinkat(pfd, leaf, 0) < 0) {
        int e = errno;
        close(pfd);
        send_errno(id, e, "unlinkat", path);
        goto done;
    }
    fsync(pfd);
    close(pfd);
    send_ok(id, "", NULL, 0);
done:
    free(path);
    free(exp_ver);
    strlist_free(&allowed);
}

static void handle_rm(int64_t id, const char *hdr) {
    char *path = json_get_str(hdr, "path");
    if (!path) { send_err(id, "EINVAL", EINVAL, "rm requires path"); return; }
    bool recursive = false, force = false;
    json_get_bool(hdr, "recursive", &recursive);
    json_get_bool(hdr, "force", &force);
    int rc = recursive ? rm_recursive(path) : unlink(path);
    if (rc < 0 && !(force && errno == ENOENT)) send_errno(id, errno, "rm", path);
    else send_ok(id, "", NULL, 0);
    free(path);
}

static void handle_rename(int64_t id, const char *hdr) {
    char *src = json_get_str(hdr, "src");
    char *dst = json_get_str(hdr, "dst");
    if (!src || !dst) { send_err(id, "EINVAL", EINVAL, "rename requires src and dst"); free(src); free(dst); return; }
    if (rename(src, dst) < 0) send_errno(id, errno, "rename", dst);
    else send_ok(id, "", NULL, 0);
    free(src);
    free(dst);
}

static void handle_copy_file(int64_t id, const char *hdr) {
    char *src = json_get_str(hdr, "src");
    char *dst = json_get_str(hdr, "dst");
    if (!src || !dst) { send_err(id, "EINVAL", EINVAL, "copyFile requires src and dst"); free(src); free(dst); return; }
    int sfd = open(src, O_RDONLY | O_CLOEXEC);
    if (sfd < 0) { send_errno(id, errno, "open(src)", src); free(src); free(dst); return; }
    struct stat st;
    fstat(sfd, &st);
    int dfd = open(dst, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, st.st_mode & 0777);
    if (dfd < 0) { int e = errno; close(sfd); send_errno(id, e, "open(dst)", dst); free(src); free(dst); return; }
    uint8_t buf[65536];
    for (;;) {
        ssize_t r = read(sfd, buf, sizeof(buf));
        if (r == 0) break;
        if (r < 0) {
            if (errno == EINTR) continue;
            int e = errno; close(sfd); close(dfd); send_errno(id, e, "read", src); free(src); free(dst); return;
        }
        if (!write_exact(dfd, buf, (size_t)r)) {
            int e = errno; close(sfd); close(dfd); send_errno(id, e, "write", dst); free(src); free(dst); return;
        }
    }
    close(sfd);
    close(dfd);
    send_ok(id, "", NULL, 0);
    free(src);
    free(dst);
}

static void handle_link(int64_t id, const char *hdr) {
    char *src = json_get_str(hdr, "src");
    char *dst = json_get_str(hdr, "dst");
    if (!src || !dst) { send_err(id, "EINVAL", EINVAL, "link requires src and dst"); free(src); free(dst); return; }
    if (link(src, dst) < 0) send_errno(id, errno, "link", dst);
    else send_ok(id, "", NULL, 0);
    free(src);
    free(dst);
}

static void handle_chmod(int64_t id, const char *hdr) {
    char *path = json_get_str(hdr, "path");
    int64_t mode_val = 0644;
    if (!path || !json_get_i64(hdr, "mode", &mode_val)) {
        send_err(id, "EINVAL", EINVAL, "chmod requires path and mode");
        free(path);
        return;
    }
    if (chmod(path, (mode_t)(mode_val & 07777)) < 0) send_errno(id, errno, "chmod", path);
    else send_ok(id, "", NULL, 0);
    free(path);
}

static void handle_truncate(int64_t id, const char *hdr) {
    char *path = json_get_str(hdr, "path");
    int64_t len = 0;
    json_get_i64(hdr, "len", &len);
    if (!path) { send_err(id, "EINVAL", EINVAL, "truncate requires path"); return; }
    if (truncate(path, (off_t)len) < 0) send_errno(id, errno, "truncate", path);
    else send_ok(id, "", NULL, 0);
    free(path);
}

static void handle_watch(int64_t id, const char *hdr) {
    char *path = json_get_str(hdr, "path");
    if (!path) { send_err(id, "EINVAL", EINVAL, "watch requires path"); return; }
    if (g_inotify_fd < 0) {
        g_inotify_fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
        if (g_inotify_fd < 0) { send_errno(id, errno, "inotify_init1", path); free(path); return; }
    }
    if (g_watch_count >= MAX_WATCHES) {
        send_err(id, "ENOSPC", ENOSPC, "max watches exceeded");
        free(path);
        return;
    }
    uint32_t mask = IN_CREATE | IN_DELETE | IN_MODIFY | IN_MOVED_FROM | IN_MOVED_TO
                  | IN_ATTRIB | IN_CLOSE_WRITE | IN_DELETE_SELF | IN_MOVE_SELF;
    int wd = inotify_add_watch(g_inotify_fd, path, mask);
    if (wd < 0) { send_errno(id, errno, "inotify_add_watch", path); free(path); return; }
    int wid = g_next_watch_id++;
    g_watches[g_watch_count++] = (WatchEntry){ .wd = wd, .watch_id = wid };
    Buf b;
    buf_init(&b);
    buf_puts(&b, "\"watchId\":");
    buf_put_i64(&b, wid);
    send_ok(id, b.data, NULL, 0);
    buf_free(&b);
    free(path);
}

static void handle_unwatch(int64_t id, const char *hdr) {
    int64_t wid = 0;
    if (!json_get_i64(hdr, "watchId", &wid)) { send_err(id, "EINVAL", EINVAL, "unwatch requires watchId"); return; }
    for (size_t i = 0; i < g_watch_count; i++) {
        if (g_watches[i].watch_id == (int)wid) {
            if (g_inotify_fd >= 0) inotify_rm_watch(g_inotify_fd, g_watches[i].wd);
            g_watches[i] = g_watches[--g_watch_count];
            break;
        }
    }
    send_ok(id, "", NULL, 0);
}

static void dispatch_request(const char *hdr, const uint8_t *body, size_t body_len) {
    int64_t id = 0;
    json_get_i64(hdr, "id", &id);
    char *op = json_get_str(hdr, "op");
    if (!op) {
        send_err(id, "EINVAL", EINVAL, "missing op");
        return;
    }
    if (strcmp(op, "ping") == 0) handle_ping(id);
    else if (strcmp(op, "resolve") == 0) handle_resolve(id, hdr);
    else if (strcmp(op, "stat") == 0) handle_stat(id, hdr, false);
    else if (strcmp(op, "lstat") == 0) handle_stat(id, hdr, true);
    else if (strcmp(op, "list") == 0) handle_list(id, hdr);
    else if (strcmp(op, "read") == 0) handle_read(id, hdr);
    else if (strcmp(op, "writeAtomic") == 0) handle_write_atomic(id, hdr, body, body_len);
    else if (strcmp(op, "writeBegin") == 0) handle_write_begin(id, hdr);
    else if (strcmp(op, "writeChunk") == 0) handle_write_chunk(id, hdr, body, body_len);
    else if (strcmp(op, "writeCommit") == 0) handle_write_commit(id, hdr);
    else if (strcmp(op, "writeAbort") == 0) handle_write_abort(id, hdr);
    else if (strcmp(op, "append") == 0) handle_write_range(id, hdr, body, body_len, true);
    else if (strcmp(op, "writeAt") == 0) handle_write_range(id, hdr, body, body_len, false);
    else if (strcmp(op, "mkdir") == 0) handle_mkdir(id, hdr);
    else if (strcmp(op, "mkdtemp") == 0) handle_mkdtemp(id, hdr);
    else if (strcmp(op, "unlink") == 0) handle_unlink(id, hdr);
    else if (strcmp(op, "rm") == 0) handle_rm(id, hdr);
    else if (strcmp(op, "rename") == 0) handle_rename(id, hdr);
    else if (strcmp(op, "copyFile") == 0) handle_copy_file(id, hdr);
    else if (strcmp(op, "link") == 0) handle_link(id, hdr);
    else if (strcmp(op, "chmod") == 0) handle_chmod(id, hdr);
    else if (strcmp(op, "truncate") == 0) handle_truncate(id, hdr);
    else if (strcmp(op, "watch") == 0) handle_watch(id, hdr);
    else if (strcmp(op, "unwatch") == 0) handle_unwatch(id, hdr);
    else send_err(id, "ENOSYS", ENOSYS, "unknown op");
    free(op);
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    if (argc >= 3 && strcmp(argv[1], "--vsock") == 0) {
        unsigned long port = strtoul(argv[2], NULL, 10);
        if (port == 0 || port > 0xffffffffUL) {
            fprintf(stderr, "dsh-fsd: invalid vsock port '%s'\n", argv[2]);
            return 2;
        }
        int s = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if (s >= 0 && s < 3) {
            int duped = fcntl(s, F_DUPFD_CLOEXEC, 3);
            close(s);
            s = duped;
        }
        struct sockaddr_vm addr;
        memset(&addr, 0, sizeof(addr));
        addr.svm_family = AF_VSOCK;
        addr.svm_cid = VMADDR_CID_HOST;
        addr.svm_port = (unsigned int)port;
        if (s < 0 || connect(s, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
            fprintf(stderr, "dsh-fsd: connect vsock port %lu failed: %s\n", port, strerror(errno));
            if (s >= 0) close(s);
            return 1;
        }
        g_in_fd = s;
        g_out_fd = s;
    }

    for (;;) {
        struct pollfd fds[2];
        nfds_t nfds = 1;
        fds[0].fd = g_in_fd;
        fds[0].events = POLLIN;
        fds[0].revents = 0;
        if (g_inotify_fd >= 0) {
            fds[1].fd = g_inotify_fd;
            fds[1].events = POLLIN;
            fds[1].revents = 0;
            nfds = 2;
        }
        int ready = poll(fds, nfds, -1);
        if (ready < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (nfds == 2 && (fds[1].revents & POLLIN)) {
            drain_inotify();
        }
        if (fds[0].revents & (POLLIN | POLLHUP)) {
            uint8_t prefix[8];
            if (!read_exact(g_in_fd, prefix, 8)) break;
            uint32_t hl = (uint32_t)prefix[0]
                        | ((uint32_t)prefix[1] << 8)
                        | ((uint32_t)prefix[2] << 16)
                        | ((uint32_t)prefix[3] << 24);
            uint32_t bl = (uint32_t)prefix[4]
                        | ((uint32_t)prefix[5] << 8)
                        | ((uint32_t)prefix[6] << 8 * 2)
                        | ((uint32_t)prefix[7] << 8 * 3);
            /* Keep both allocations bounded independently of the total file size. */
            if (hl > (4u << 20) || bl > (4u << 20)) break;
            char *hdr = malloc((size_t)hl + 1);
            uint8_t *body = bl ? malloc((size_t)bl) : NULL;
            if (!hdr || (bl && !body)) {
                free(hdr);
                free(body);
                break;
            }
            if ((hl && !read_exact(g_in_fd, hdr, hl)) || (bl && !read_exact(g_in_fd, body, bl))) {
                free(hdr);
                free(body);
                break;
            }
            hdr[hl] = '\0';
            dispatch_request(hdr, body, bl);
            free(hdr);
            free(body);
            drain_inotify();
        }
    }
    abort_all_write_sessions();
    if (g_inotify_fd >= 0) close(g_inotify_fd);
    if (g_in_fd != STDIN_FILENO) close(g_in_fd);
    return 0;
}
