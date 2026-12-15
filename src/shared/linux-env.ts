// Linux's private ext4 disk supports shared mmap on read/write files.
// Keep /tmp available separately for exchanging files with host commands.
const TMPDIR = '/data/dsh-tmp'

export const linuxEnv = {
  TMPDIR,
  XDG_CACHE_HOME: TMPDIR + '/cache',
  PIP_NO_CACHE_DIR: '1',
} as const
