#if VM_PROFILE
import WebKit
import os.signpost

// Enabled only for a profiling build launched with a test flag. The separate
// loopback origin keeps the guest disk and workspace out of the regular app.
@MainActor
enum VMProfile {
    static let hashOnly = CommandLine.arguments.contains("--profile-hash")
    static let frames = CommandLine.arguments.contains("--profile-frames")
    static let enabled = frames || hashOnly || CommandLine.arguments.contains("--profile-vm")
    private static let log = OSLog(subsystem: "dev.dpsk.anywhere", category: .pointsOfInterest)
    private static var started = false

    static func run(_ web: WKWebView) async {
        guard !started else { return }
        started = true
        let app = UIApplication.shared
        app.isIdleTimerDisabled = true
        web.isUserInteractionEnabled = frames
        defer {
            app.isIdleTimerDisabled = false
            web.isUserInteractionEnabled = true
        }
        let result = URL.cachesDirectory.appending(path: "vm-profile.json")
        var events: [[String: Any]] = []
        let process = ProcessInfo.processInfo
        func mark(_ name: String, _ value: Any = "") throws {
            os_signpost(.event, log: log, name: "DSHPhase", "%{public}s", name)
            events.append(["phase": name, "value": value, "pid": process.processIdentifier,
                           "time": Date().timeIntervalSince1970, "uptime": process.systemUptime,
                           "thermal": process.thermalState.rawValue, "lowPower": process.isLowPowerModeEnabled])
            try JSONSerialization.data(withJSONObject: events).write(to: result, options: .atomic)
            if name != "failed" && (app.applicationState != .active || process.thermalState.rawValue >= 2) {
                throw NSError(domain: "Inactive or hot", code: 1)
            }
        }
        func js(_ source: String) async throws -> Any {
            try await web.callAsyncJavaScript("const api = window.__DSH_BROWSER__; " + source,
                                               arguments: [:], in: nil, contentWorld: .page) ?? ""
        }
        func idle(_ name: String, running: Bool) async throws {
            try await Task.sleep(for: .seconds(5))
            let check = "return (await api.vmStatus()).running"
            guard try await js(check) as? Bool == running else { throw NSError(domain: "Unexpected VM state", code: 1) }
            try mark(name)
            try await Task.sleep(for: .seconds(30))
            guard try await js(check) as? Bool == running else { throw NSError(domain: "VM state changed", code: 1) }
        }
        func hash(_ name: String, guest: Bool) async throws {
            try mark(name)
            let count = try await web.callAsyncJavaScript("""
                const api = window.__DSH_BROWSER__
                if ((await api.vmStatus()).running !== guest) throw Error('Unexpected VM state')
                const zeros = guest ? null : new Uint8Array(4 * 1024 * 1024)
                const start = performance.now()
                let count = 0
                do {
                    let hex
                    if (guest) {
                        const r = await api.vmExec('sh', ['-ec',
                            'dd if=/dev/zero bs=65536 count=64 2>/dev/null | sha256sum'])
                        if (r.exitCode !== 0) throw Error('Guest hash failed')
                        hex = r.stdout.split(' ')[0]
                    } else {
                        const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', zeros))
                        hex = Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('')
                    }
                    if (hex !== 'bb9f8df61474d25e71fa00722318cd387396ca1736605e1248821cc0de3d3af8')
                        throw Error('Unexpected hash')
                    count++
                } while (performance.now() - start < 18000)
                return count
                """, arguments: ["guest": guest], in: nil, contentWorld: .page)
            try mark(name + "-done", count ?? 0)
        }

        do {
            _ = try await js("""
                for (let i = 0; i < 300 && !performance.getEntriesByName('dsh:mounted').length; i++)
                    await new Promise(resolve => setTimeout(resolve, 100))
                if (!performance.getEntriesByName('dsh:mounted').length) throw Error('Mount timeout')
                """)
            try mark("ready")
            if frames {
                for phase in ["setup", "drawer", "boot-drawer", "idle-drawer", "busy-drawer",
                              "after-drawer", "typing", "settings", "scroll", "reopen-settings"] {
                    try mark(phase)
                    let result = try await web.callAsyncJavaScript(frameTest, arguments: ["phase": phase],
                                                                   in: nil, contentWorld: .page)
                    try mark(phase + "-done", result ?? "")
                }
                try mark("done")
                return
            }
            if hashOnly {
                for name in ["web-1", "load", "web-2"] {
                    if name == "load" { _ = try await js("return await api.vmExec('uname', ['-sm'])") }
                    try await Task.sleep(for: .seconds(5))
                    try await hash(name, guest: name == "load")
                    if name == "load" { _ = try await js("return await api.vmStop()") }
                }
                try mark("done")
                return
            }
            for i in 1...3 {
                try await idle("off-\(i)", running: false)
                try mark("boot-\(i)")
                let boot = try await js("""
                    const start = performance.now()
                    const r = await api.vmExec('uname', ['-sm'])
                    if (r.exitCode || !r.stdout.includes('aarch64')) throw Error('Guest did not boot')
                    return { firstCommandMs: performance.now() - start, kernelMs: (await api.vmStatus()).bootMs }
                    """)
                try mark("ready-\(i)", boot)
                try await idle("idle-\(i)", running: true)
                if i == 3 {
                    try mark("commands")
                    let timings = try await js("""
                        const ms = []
                        for (let i = 0; i < 20; i++) {
                            const t = performance.now()
                            const r = await api.vmExec('uname', ['-sm'])
                            if (r.exitCode !== 0) throw Error('Command failed')
                            ms.push(performance.now() - t)
                        }
                        return ms
                        """)
                    try mark("commands-done", timings)
                    try await hash("load", guest: true)
                    try await idle("post-load", running: true)
                }
                try mark("stop-\(i)")
                _ = try await js("return await api.vmStop()")
                try mark("stopped-\(i)")
            }
            try await idle("off-4", running: false)
            try mark("done")
        } catch {
            try? mark("failed", String(describing: error))
        }
    }

    // Exercise real controls on the isolated, signed-out profile. Do not send a draft.
    private static let frameTest = """
        const api = window.__DSH_BROWSER__
        const one = s => document.querySelector(s)
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
        const open = () => one('[data-shell-leading] button').click()
        const close = () => one('[data-sidebar-mask]').click()
        if (phase === 'setup') {
            for (let i = 0; i < 30; i++) {
                await wait(250)
                const dialog = Array.from(document.querySelectorAll('[role=dialog][aria-modal=true]')).at(-1)
                if (!dialog && one('[data-composer-input]') && i >= 8) break
                if (!dialog) continue
                const button = Array.from(dialog.querySelectorAll('button')).find(b => /^(继续|Continue)$/.test(b.innerText.trim()))
                if (button) button.click()
                else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
            }
            await wait(800)
            if (!one('[data-composer-input]') || one('[role=dialog][aria-modal=true]'))
                throw Error('Unexpected onboarding state')
            if (!one('[data-sidebar-collapsed]')) { close(); await wait(500) }
            return { width: innerWidth, height: innerHeight }
        }
        const gaps = []
        async function animate(ms, update) {
            let first, last
            do {
                await new Promise(resolve => requestAnimationFrame(resolve))
                const now = performance.now()
                first ??= now
                if (last !== undefined) gaps.push(now - last)
                last = now
                update(now - first)
            } while (last - first < ms)
        }
        if (phase.endsWith('drawer')) {
            let count = 0, jobs = 0, running = true, work
            await animate(4800, t => {
                if (count === 0 && phase === 'boot-drawer') work = api.vmExec('uname', ['-sm'])
                if (count === 0 && phase === 'busy-drawer') work = (async () => {
                    while (running) {
                        const r = await api.vmExec('sh', ['-ec', 'dd if=/dev/zero bs=65536 count=64 2>/dev/null | sha256sum'])
                        if (r.exitCode !== 0) throw Error('Load failed')
                        jobs++
                    }
                })()
                if (count < 12 && t >= count * 400) {
                    if (!!one('[data-sidebar-collapsed]') !== (count % 2 === 0)) throw Error('Drawer did not toggle')
                    if (count % 2 === 0) open()
                    else close()
                    count++
                }
            })
            running = false
            await work
            if (count !== 12 || !one('[data-sidebar-collapsed]')) throw Error('Drawer incomplete')
            const vm = (await api.vmStatus()).running
            if (vm !== ['boot-drawer', 'idle-drawer', 'busy-drawer'].includes(phase)) throw Error('Wrong guest state')
            if (phase === 'busy-drawer') await api.vmStop()
            return { gaps, count, jobs, vm }
        }
        if (phase === 'typing') {
            const box = one('[data-composer-input]')
            box.focus()
            let edits = 0
            await animate(4000, t => {
                if (t >= edits * 80) {
                    document.execCommand('insertText', false, 'x')
                    edits++
                }
            })
            const chars = box.textContent.length
            document.execCommand('selectAll')
            document.execCommand('delete')
            box.blur()
            if (chars < 40) throw Error('No edits')
            return { gaps, chars }
        }
        if (phase.endsWith('settings')) {
            if (phase === 'reopen-settings') {
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
                await wait(550)
                if (one('[data-shortcut-modal=settings]')) throw Error('Settings did not close')
            }
            if (one('[data-sidebar-collapsed]')) open()
            await wait(550)
            one('button[aria-label="账号菜单"],button[aria-label="Account menu"]').click()
            await wait(300)
            const settings = Array.from(document.querySelectorAll('[role=menuitem]')).find(b => /设置|Settings/.test(b.innerText))
            if (!settings) throw Error('Missing settings menu')
            await animate(1400, () => { if (settings.isConnected && !gaps.length) settings.click() })
            if (!one('[data-shortcut-modal=settings]')) throw Error('Settings did not open')
            return { gaps }
        }
        const area = one('[data-shortcut-modal=settings]').lastElementChild
        const distance = area.scrollHeight - area.clientHeight
        if (distance < 50) throw Error('No scroll range')
        let max = 0
        await animate(6000, t => {
            area.scrollTop = distance * (1 - Math.cos(t * Math.PI / 1000)) / 2
            max = Math.max(max, area.scrollTop)
        })
        if (max < distance * 0.95) throw Error('Scroll incomplete')
        return { gaps, distance, max }
        """
}
#endif
