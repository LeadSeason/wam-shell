import { test, eq } from "./framework"
import {
    formatGpuPool,
    formatGpuPressureDesc,
    formatPanelGpu,
    gpuPanelTag,
    gpuPressureLevel,
    formatGpuSub,
    formatRate,
    formatTopMem,
    formatUptime,
    parseDrmSize,
    parseFdinfoDrmMem,
    normalizePciId,
    parseNvidiaApps,
    parseNvidiaGpuLine,
    parsePciName,
    poolPct,
    shortGpuName,
    parsePsiAvg60,
    cpuAlertText,
    ramStalledText,
    MEM_PRESSURE_ELEVATED,
    cpuPinned,
    cpuPressureLevel,
    CPU_PRESSURE_WARN,
    CPU_PRESSURE_CRIT,
    CPU_BUSY_SAMPLES,
    CPU_BUSY_WARN,
    parseProcStat,
    ramPressureLevel,
    parseVmstatSwap,
    diskPressureLevel,
    DISK_USED_WARN,
    DISK_USED_CRIT,
    sumDiskSectors,
    twoDigitForm,
    padReadings,
} from "../src/lib/sysstats"

test("formatRate: bytes below 1 KiB stay in B/s", () => {
    eq(formatRate(0), "0 B/s")
    eq(formatRate(512), "512 B/s")
    eq(formatRate(1023), "1023 B/s")
})

test("formatRate: KiB range rounds to whole KB/s", () => {
    eq(formatRate(1024), "1 KB/s")
    eq(formatRate(1536), "2 KB/s")
    eq(formatRate(1024 * 1024 - 1), "1024 KB/s")
})

test("formatRate: MiB range keeps one decimal", () => {
    eq(formatRate(1024 * 1024), "1.0 MB/s")
    eq(formatRate(2.5 * 1024 * 1024), "2.5 MB/s")
})

test("formatUptime: two units, coarser first", () => {
    eq(formatUptime(0), "0 min")
    eq(formatUptime(59), "0 min")
    eq(formatUptime(12 * 60 + 30), "12 min")
    eq(formatUptime(5 * 3600 + 12 * 60), "5 h 12 min")
    eq(formatUptime(3 * 86400 + 2 * 3600 + 45 * 60), "3 d 2 h")
})

// /proc/diskstats: sectors read = field 6, written = field 10
test("sumDiskSectors: whole disks only, no partition double-count", () => {
    const text = [
        " 259 0 nvme0n1 100 0 1000 0 200 0 4000 0 0 0 0",
        " 259 1 nvme0n1p1 50 0 500 0 100 0 2000 0 0 0 0",
        " 259 2 nvme0n1p2 50 0 500 0 100 0 2000 0 0 0 0",
        "   8 0 sda 10 0 100 0 20 0 400 0 0 0 0",
        "   8 1 sda1 10 0 100 0 20 0 400 0 0 0 0",
        " 179 0 mmcblk0 5 0 50 0 10 0 200 0 0 0 0",
        " 179 1 mmcblk0p1 5 0 50 0 10 0 200 0 0 0 0",
        " 252 0 zram0 999 0 9999 0 999 0 9999 0 0 0 0",
        "   7 0 loop0 999 0 9999 0 999 0 9999 0 0 0 0",
        "",
    ].join("\n")
    const { rSec, wSec } = sumDiskSectors(text)
    eq(rSec, 1000 + 100 + 50)
    eq(wSec, 4000 + 400 + 200)
})

test("sumDiskSectors: empty and malformed input", () => {
    eq(sumDiskSectors(""), { rSec: 0, wSec: 0 })
    eq(sumDiskSectors(" 259 0 nvme0n1 100\n"), { rSec: 0, wSec: 0 })
})

// /proc/pressure/memory: the warning keys on the "some" line's avg60
test("parsePsiAvg60: reads avg60 off the some line", () => {
    const text = [
        "some avg10=1.50 avg60=0.75 avg300=0.21 total=186644715",
        "full avg10=1.20 avg60=0.60 avg300=0.18 total=184899489",
        "",
    ].join("\n")
    eq(parsePsiAvg60(text), 0.75)
})

test("parsePsiAvg60: no some line, or garbage, is null", () => {
    eq(parsePsiAvg60("full avg10=0.00 avg60=0.05 avg300=0.21 total=1\n"), null)
    eq(parsePsiAvg60(""), null)
    eq(parsePsiAvg60("some\n"), null)
})

// /proc/<pid>/stat: comm can hold spaces and parens, rss is field 24
// (index 21 after the closing paren), in 4 KiB pages
test("parseProcStat: comm with spaces and parens, rss in bytes", () => {
    const stat = "1234 (my (weird) proc) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 256 0"
    eq(parseProcStat(stat), ["my (weird) proc", 256 * 4096])
})

test("parseProcStat: garbage is null", () => {
    eq(parseProcStat(""), null)
    eq(parseProcStat("1234 bash"), null)
    eq(parseProcStat("1234 (bash) S not-a-number"), null)
})

test("formatTopMem: biggest first, top n, long names truncated", () => {
    const procs: [string, number][] = [
        ["brave", 1024 * 1024 * 1024],
        ["qemu-system-x86_64", 6 * 1024 * 1024 * 1024],
        ["electron", 700 * 1024 * 1024],
        ["tiny", 1],
    ]
    eq(formatTopMem(procs), "qemu-system-x86… 6.0 GB · brave 1.0 GB · electron 700.0 MB")
    eq(formatTopMem(procs, 2), "qemu-system-x86… 6.0 GB · brave 1.0 GB")
    eq(formatTopMem([]), "")
})

// the drm-total/shared/resident family carries a per-line unit and
// drops it entirely on zero; the legacy drm-memory-* keys are all KiB
test("parseDrmSize: unit suffixes, in KiB", () => {
    eq(parseDrmSize("0"), 0)
    eq(parseDrmSize("12 KiB"), 12)
    eq(parseDrmSize("2 MiB"), 2048)
    eq(parseDrmSize("1 GiB"), 1024 * 1024)
    eq(parseDrmSize("  286604 KiB  "), 286604)
})

test("parseDrmSize: garbage is zero, not NaN", () => {
    eq(parseDrmSize(""), 0)
    eq(parseDrmSize("[N/A]"), 0)
    eq(parseDrmSize("12 TiB"), 0)
})

// resident MINUS shared: a buffer mapped by two clients is counted in
// full by both, so the plain total blames each for the other's memory
test("parseFdinfoDrmMem: subtracts shared from resident", () => {
    const text = [
        "drm-pdev:\t0000:65:00.0",
        "drm-total-vram:\t286604 KiB",
        "drm-shared-vram:\t19808 KiB",
        "drm-resident-vram:\t286604 KiB",
        "drm-total-gtt:\t2 MiB",
        "drm-shared-gtt:\t0",
        "drm-resident-gtt:\t2 MiB",
        "drm-memory-vram:\t286604 KiB",
        "",
    ].join("\n")
    // 286604 - 19808 held alone; GTT reported in MiB, returned as KiB
    eq(parseFdinfoDrmMem(text), { vram: 266796, gtt: 2048, pdev: "0000:65:00.0" })
})

test("parseFdinfoDrmMem: shared exceeding resident clamps at zero", () => {
    const text = ["drm-resident-vram:\t10 KiB", "drm-shared-vram:\t40 KiB", ""].join("\n")
    eq(parseFdinfoDrmMem(text)?.vram, 0)
})

test("parseFdinfoDrmMem: resident wins over the legacy key when both exist", () => {
    const text = [
        "drm-resident-vram:\t100 KiB",
        "drm-shared-vram:\t40 KiB",
        "drm-memory-vram:\t100 KiB",
        "",
    ].join("\n")
    eq(parseFdinfoDrmMem(text)?.vram, 60)
})

// drivers with no resident/shared breakdown keep the old behaviour
// rather than reporting nothing
test("parseFdinfoDrmMem: falls back to drm-memory-* when resident is absent", () => {
    const text = [
        "pos:\t0",
        "flags:\t02100002",
        "mnt_id:\t29",
        "drm-driver:\tamdgpu",
        "drm-client-id:\t7",
        "drm-pdev:\t0000:00:00.0",
        "drm-memory-vram:\t\t12345 KiB",
        "drm-memory-gtt:\t\t6789 KiB",
        "drm-memory-cpu:\t\t100 KiB",
        "drm-memory-vram:\t\t55 KiB",
        "",
    ].join("\n")
    eq(parseFdinfoDrmMem(text), { vram: 12400, gtt: 6789, pdev: "0000:00:00.0" })
})

test("parseFdinfoDrmMem: no drm-memory lines, or garbage, is null", () => {
    eq(parseFdinfoDrmMem(""), null)
    eq(parseFdinfoDrmMem("pos:\t0\nflags:\t02100002\n"), null)
    eq(parseFdinfoDrmMem("drm-memory-vram:\n"), null)
})

// a GPU tile's sub line. null/0 is "sensor not exposed" for both
// halves: a card can publish gpu_busy_percent with no hwmon node at
// all, and nvidia-smi reports [N/A] for fields it will not answer
test("formatGpuSub: both sensors, interpunct-joined", () => {
    eq(formatGpuSub(52, 1345), "52\u00b0C \u00b7 1345 MHz")
})

test("formatGpuSub: either half alone when the other is missing", () => {
    eq(formatGpuSub(52, null), "52\u00b0C")
    eq(formatGpuSub(null, 1345), "1345 MHz")
    eq(formatGpuSub(52, 0), "52\u00b0C")
})

test("formatGpuSub: neither sensor is an empty sub, not a stray separator", () => {
    eq(formatGpuSub(null, null), "")
    eq(formatGpuSub(0, 0), "")
})

// nvidia-smi pads the PCI domain to 8 hex digits, sysfs uses 4; the two
// have to compare equal or per-card attribution silently matches nothing
test("normalizePciId: nvidia and sysfs spellings converge", () => {
    eq(normalizePciId("00000000:64:00.0"), "0000:64:00.0")
    eq(normalizePciId("0000:65:00.0"), "0000:65:00.0")
    eq(normalizePciId("0000:65:00.0 "), "0000:65:00.0")
    eq(normalizePciId("00000000:64:00.0".toUpperCase()), "0000:64:00.0")
})

// hwdata pci.ids: vendors at column 0, their devices tab-indented under
test("parsePciName: prefers the bracketed marketing name", () => {
    const db = [
        "# comment",
        "1002  Advanced Micro Devices, Inc. [AMD/ATI]",
        "\t150e  Strix [Radeon 880M / 890M]",
        "\t1234  Some Plain Name",
        "10de  NVIDIA Corporation",
        "\t2820  AD106M [GeForce RTX 4070 Max-Q]",
        "",
    ].join("\n")
    eq(parsePciName(db, "1002", "150e"), "Radeon 880M / 890M")
    eq(parsePciName(db, "1002", "1234"), "Some Plain Name")
    eq(parsePciName(db, "10de", "2820"), "GeForce RTX 4070 Max-Q")
})

test("parsePciName: a device id from ANOTHER vendor's section is not a hit", () => {
    const db = ["1002  AMD", "\t150e  Strix [Radeon 890M]", "10de  NVIDIA", ""].join("\n")
    // 150e belongs to 1002, so asking 10de for it must miss
    eq(parsePciName(db, "10de", "150e"), "")
    eq(parsePciName(db, "9999", "150e"), "")
    eq(parsePciName("", "1002", "150e"), "")
})

test("shortGpuName: drops the vendor prefix and the trailing GPU", () => {
    eq(shortGpuName("NVIDIA GeForce RTX 4070 Laptop GPU"), "GeForce RTX 4070 Laptop")
    eq(shortGpuName("Radeon 890M"), "Radeon 890M")
})

// one --query-gpu row. The NAME may contain commas, so the row is split
// from both ends rather than positionally
test("parseNvidiaGpuLine: full row", () => {
    eq(
        parseNvidiaGpuLine(
            "0, NVIDIA GeForce RTX 4070 Laptop GPU, 00000000:64:00.0, 43, 44, 7404, 8188, 9.55, 210",
        ),
        {
            index: "0",
            name: "NVIDIA GeForce RTX 4070 Laptop GPU",
            pdev: "0000:64:00.0",
            busy: 43,
            temp: 44,
            vram: [7404, 8188],
            watts: 9.55,
            clock: 210,
        },
    )
})

test("parseNvidiaGpuLine: a comma in the model name survives", () => {
    const r = parseNvidiaGpuLine("1, Weird, Named GPU, 00000000:01:00.0, 1, 2, 3, 4, 5, 6")
    eq(r?.name, "Weird, Named GPU")
    eq(r?.index, "1")
    eq(r?.clock, 6)
})

test("parseNvidiaGpuLine: [N/A] fields are null, not zero", () => {
    const r = parseNvidiaGpuLine("0, GPU, 00000000:01:00.0, [N/A], 44, 7404, 8188, [N/A], 210")
    eq(r?.busy, null)
    eq(r?.watts, null)
    eq(r?.temp, 44)
})

test("parseNvidiaGpuLine: garbage and short rows are null", () => {
    eq(parseNvidiaGpuLine(""), null)
    eq(parseNvidiaGpuLine("0, GPU, 1, 2"), null)
    eq(parseNvidiaGpuLine("notanindex, GPU, 00000000:01:00.0, 1, 2, 3, 4, 5, 6"), null)
})

// nvidia-smi --query-compute-apps=gpu_bus_id,process_name,used_memory.
// The fdinfo walk cannot see nvidia VRAM at all, so this is the only
// per-process source for that card — and it must be filtered to the
// card being warned about
test("parseNvidiaApps: basenames the path, MiB -> bytes, filtered by card", () => {
    const text = [
        "00000000:64:00.0, /usr/lib/firefox/firefox, 7086",
        "00000000:01:00.0, /usr/bin/other, 512",
        "",
    ].join("\n")
    eq(parseNvidiaApps(text, "0000:64:00.0"), [["firefox", 7086 * 1024 * 1024]])
    eq(parseNvidiaApps(text, "0000:01:00.0"), [["other", 512 * 1024 * 1024]])
})

test("parseNvidiaApps: a path containing a comma splits on the LAST one", () => {
    eq(parseNvidiaApps("00000000:01:00.0, /opt/we,ird/app, 64\n", "0000:01:00.0"), [
        ["app", 64 * 1024 * 1024],
    ])
})

test("parseNvidiaApps: [N/A], zero and garbage are dropped", () => {
    eq(parseNvidiaApps("00000000:01:00.0, /usr/bin/x, [N/A]\n", "0000:01:00.0"), [])
    eq(parseNvidiaApps("00000000:01:00.0, /usr/bin/x, 0\n", "0000:01:00.0"), [])
    eq(parseNvidiaApps("", "0000:01:00.0"), [])
    eq(parseNvidiaApps("no comma here 123\n", "0000:01:00.0"), [])
})

// the pressure warning's detail line, now ONE card's. The bug this
// replaces: the level was max(all cards) while the text always printed
// whichever card owned a sysfs node, so a saturated dGPU showed the
// iGPU's calm numbers — and with two cards over, only one was named
const gpu = (
    name: string,
    vendor: "amd" | "nvidia",
    vram: [number, number],
    gtt: [number, number] | null,
) => ({
    id: `x:${name}`,
    name,
    vendor,
    pdev: "0000:00:00.0",
    busy: 9,
    temp: 9,
    clock: 9,
    watts: 9,
    vram,
    gtt,
})

const HOT_NV = gpu("RTX 4070", "nvidia", [7900, 8188], null)
const HOT_AMD = gpu("Radeon 890M", "amd", [7900, 8192], [10500, 11814])
const CALM_AMD = gpu("Radeon 890M", "amd", [1611, 8192], [144, 11814])

test("formatGpuPressureDesc: names the card when there is a second to confuse it with", () => {
    eq(formatGpuPressureDesc(HOT_NV, true), "RTX 4070 VRAM 7900/8188 MiB")
    eq(formatGpuPressureDesc(HOT_NV, false), "VRAM 7900/8188 MiB")
})

test("formatGpuPressureDesc: one card over on both pools is named once", () => {
    eq(
        formatGpuPressureDesc(HOT_AMD, true),
        "Radeon 890M VRAM 7900/8192 MiB \u00b7 GTT 10500/11814 MiB",
    )
})

test("formatGpuPressureDesc: a calm GTT is not listed beside a hot VRAM", () => {
    // the 1%-full GTT is what made the old warning read as a false alarm
    const g = gpu("Radeon 890M", "amd", [7900, 8192], [144, 11814])
    eq(formatGpuPressureDesc(g, true), "Radeon 890M VRAM 7900/8192 MiB")
})

test("formatGpuPressureDesc: GTT alone when GTT is the only pool over", () => {
    const g = gpu("Radeon 890M", "amd", [1611, 8192], [11400, 11814])
    eq(formatGpuPressureDesc(g, true), "Radeon 890M GTT 11400/11814 MiB")
})

test("formatGpuPressureDesc: a calm card has no line at all", () => {
    eq(formatGpuPressureDesc(CALM_AMD, true), "")
})

// each card carries its OWN severity: one critical card must not paint
// a merely-high one red, and vice versa
test("gpuPressureLevel: from the worse of the card's two pools", () => {
    eq(gpuPressureLevel(CALM_AMD), "")
    eq(gpuPressureLevel(HOT_NV), "critical")
    eq(gpuPressureLevel(gpu("a", "nvidia", [7100, 8188], null)), "warn")
})

test("gpuPressureLevel: GTT alone can raise the level", () => {
    eq(gpuPressureLevel(gpu("a", "amd", [100, 8192], [11400, 11814])), "critical")
    eq(gpuPressureLevel(gpu("a", "amd", [100, 8192], [10300, 11814])), "warn")
})

test("gpuPressureLevel: thresholds are exact, not rounded into", () => {
    // 84.9% must not round up to the 85% warn threshold
    eq(gpuPressureLevel(gpu("a", "nvidia", [8490, 10000], null)), "")
    eq(gpuPressureLevel(gpu("a", "nvidia", [8500, 10000], null)), "warn")
    eq(gpuPressureLevel(gpu("a", "nvidia", [9490, 10000], null)), "warn")
    eq(gpuPressureLevel(gpu("a", "nvidia", [9500, 10000], null)), "critical")
})

test("gpuPressureLevel: a card reporting no memory at all is not over", () => {
    eq(gpuPressureLevel(gpu("a", "nvidia", [0, 0], null)), "")
})

// The panel draws one stat per card, so each needs a name short enough
// to sit beside cpu, ram and the network rates
test("gpuPanelTag: a lone card is just GPU", () => {
    eq(gpuPanelTag(["amd:card0"], 0), "GPU")
    eq(gpuPanelTag([], 0), "GPU")
})

test("gpuPanelTag: the hybrid case is told apart by vendor", () => {
    const ids = ["amd:card0", "nv:0"]
    eq(gpuPanelTag(ids, 0), "AMD")
    eq(gpuPanelTag(ids, 1), "NV")
})

test("gpuPanelTag: same-vendor cards fall back to list position", () => {
    const ids = ["amd:card0", "amd:card1"]
    eq(gpuPanelTag(ids, 0), "GPU0")
    eq(gpuPanelTag(ids, 1), "GPU1")
    // three cards, two of them AMD: position for all of them, so the
    // odd one out is not the only card named differently
    const mixed = ["amd:card0", "amd:card1", "nv:0"]
    eq(gpuPanelTag(mixed, 2), "GPU2")
})

test("formatPanelGpu: a sensor the card does not expose is left out", () => {
    eq(formatPanelGpu("GPU", 17, 48), "GPU 17% 48°C")
    eq(formatPanelGpu("NV", 0, null), "NV 0%")
    eq(formatPanelGpu("AMD", null, 44), "AMD 44°C")
    eq(formatPanelGpu("GPU", null, null), "GPU")
})

// GB, not MiB, and not a cosmetic choice: measured at the pane's 440px
// the MiB spelling makes the tile 217px against a 208px per-column
// budget, which flips the whole homogeneous FlowBox to one column
test("formatGpuPool: MiB in, one-decimal GB out", () => {
    eq(formatGpuPool("VRAM", 7900, 8188), "VRAM 7.7/8.0 GB")
    eq(formatGpuPool("GTT", 10500, 11814), "GTT 10.3/11.5 GB")
    eq(formatGpuPool("VRAM", 0, 8192), "VRAM 0.0/8.0 GB")
})

test("poolPct: whole percent, and a zero total is not a divide by zero", () => {
    eq(poolPct(7900, 8188), 96)
    eq(poolPct(1611, 8192), 20)
    eq(poolPct(0, 0), 0)
    eq(poolPct(100, 0), 0)
})

// the panel graph recolors off this, so a wrong verdict is a red bar on
// an idle machine (or a green one on a machine about to be OOM-killed)
test("ramPressureLevel: PSI drives it when the kernel reports it", () => {
    eq(ramPressureLevel(0, 40), "")
    eq(ramPressureLevel(4.99, 40), "")
    eq(ramPressureLevel(5, 40), "warn")
    eq(ramPressureLevel(19.99, 40), "warn")
    eq(ramPressureLevel(20, 40), "critical")
})

test("ramPressureLevel: used% is the fallback on a psi=0 kernel", () => {
    eq(ramPressureLevel(null, 89), "")
    eq(ramPressureLevel(null, 90), "warn")
    eq(ramPressureLevel(null, 95), "warn")
    eq(ramPressureLevel(null, 96), "critical")
})

// PSI says nothing until something has ALREADY stalled: a box at 97%
// one allocation from the OOM killer has not stalled yet
test("ramPressureLevel: the worse of the two votes wins", () => {
    eq(ramPressureLevel(0, 97), "critical")
    eq(ramPressureLevel(25, 10), "critical")
    eq(ramPressureLevel(0, 91), "warn")
    eq(ramPressureLevel(6, 10), "warn")
})

// storage: the lines sit far above RAM's on purpose — a filesystem at
// 85% has years of that being normal, and a warn that never clears
// teaches the eye to ignore the yellow
test("diskPressureLevel: the two thresholds, exactly", () => {
    eq(diskPressureLevel(0), "")
    eq(diskPressureLevel(85), "") // comfortably full, not news
    eq(diskPressureLevel(DISK_USED_WARN - 1), "")
    eq(diskPressureLevel(DISK_USED_WARN), "warn")
    eq(diskPressureLevel(DISK_USED_CRIT - 1), "warn")
    eq(diskPressureLevel(DISK_USED_CRIT), "critical")
    eq(diskPressureLevel(100), "critical")
})

// /proc/vmstat: pswpin/pswpout are cumulative pages since boot; the
// reader deltas them into the swap activity rate
test("parseVmstatSwap: reads the cumulative pswpin/pswpout pages", () => {
    const vmstat = ["nr_free_pages 1234567", "pswpin 1861", "pswpout 4097", ""].join("\n")
    eq(parseVmstatSwap(vmstat), { inPages: 1861, outPages: 4097 })
})

test("parseVmstatSwap: absent, malformed or trailing text is zero, not NaN", () => {
    eq(parseVmstatSwap(""), { inPages: 0, outPages: 0 })
    eq(parseVmstatSwap("pswpin abc\npswpout 1\n"), { inPages: 0, outPages: 1 })
    // "pswpin 7 extra" is not a vmstat line the kernel emits — strict
    // match, so a trailing payload cannot half-parse
    eq(parseVmstatSwap("pswpin 7 extra\n"), { inPages: 0, outPages: 0 })
    eq(parseVmstatSwap("npswpin 9\nnpswpout 9\n"), { inPages: 0, outPages: 0 })
})

// CPU flashes like RAM and GPU do, so the thresholds carry the whole
// weight of not crying wolf: a full-width build settles near 25%
test("cpuPressureLevel: the two thresholds, exactly", () => {
    eq(cpuPressureLevel(0), "")
    eq(cpuPressureLevel(CPU_PRESSURE_WARN - 0.01), "")
    eq(cpuPressureLevel(CPU_PRESSURE_WARN), "warn")
    eq(cpuPressureLevel(CPU_PRESSURE_CRIT - 0.01), "warn")
    eq(cpuPressureLevel(CPU_PRESSURE_CRIT), "critical")
    eq(cpuPressureLevel(100), "critical")
})

// the whole point of measuring before picking numbers: -j24 must never
// colour the panel, let alone flash it
test("cpuPressureLevel: a full-width build stays clear of both lines", () => {
    eq(cpuPressureLevel(0.3), "") // idle
    eq(cpuPressureLevel(25), "") // -j24, settled
    eq(cpuPressureLevel(40), "") // -j24 with headroom to spare
})

test("cpuPressureLevel: a psi=0 kernel reports nothing rather than fine", () => {
    eq(cpuPressureLevel(null), "")
})

// utilization is the SECOND trigger, and a weaker claim: pegged cores
// colour the stat, only a deep run queue may flash it
test("cpuPressureLevel: pegged cores warn and stop there", () => {
    eq(cpuPressureLevel(0.3, true), "warn")
    eq(cpuPressureLevel(CPU_PRESSURE_CRIT - 0.01, true), "warn")
    eq(cpuPressureLevel(0.3, false), "")
})

// the whole point of the second trigger: it must survive the kernel
// having no PSI to offer at all
test("cpuPressureLevel: pegged cores warn on a psi=0 kernel too", () => {
    eq(cpuPressureLevel(null, true), "warn")
    eq(cpuPressureLevel(null, false), "")
})

// PSI still owns critical, and outranks utilization wherever they meet
test("cpuPressureLevel: a deep queue outranks a merely busy machine", () => {
    eq(cpuPressureLevel(CPU_PRESSURE_CRIT, true), "critical")
    eq(cpuPressureLevel(CPU_PRESSURE_WARN, false), "warn")
})

const busyHist = (...vs: number[]) => vs.map(v => ({ v }))
const flat = (v: number, n = CPU_BUSY_SAMPLES) => busyHist(...Array.from({ length: n }, () => v))

// a shell three seconds old has watched startup peg the cores and
// knows nothing about the machine yet
test("cpuPinned: silent until the whole window has been observed", () => {
    eq(cpuPinned([]), false)
    eq(cpuPinned(flat(100, CPU_BUSY_SAMPLES - 1)), false)
    eq(cpuPinned(flat(100)), true)
})

// a mean, not every(): one scheduler dip must not disarm a condition
// that took fifteen seconds to arm
test("cpuPinned: one dip does not disarm it", () => {
    const dipped = flat(100, CPU_BUSY_SAMPLES - 1)
    dipped.push({ v: 90 })
    eq(cpuPinned(dipped), true)
})

// and the flip side — a busy machine with real headroom stays quiet
test("cpuPinned: a heavy but not pegged load stays clear", () => {
    eq(cpuPinned(flat(CPU_BUSY_WARN - 1)), false)
    eq(cpuPinned(flat(CPU_BUSY_WARN)), true)
    const sawtooth = Array.from({ length: CPU_BUSY_SAMPLES }, (_, i) => (i % 2 ? 100 : 80))
    eq(cpuPinned(busyHist(...sawtooth)), false)
})

// only the older samples are pegged; the window has moved on
test("cpuPinned: reads the tail, not the whole history", () => {
    eq(cpuPinned([...flat(100), ...flat(10)]), false)
})

test("cpuAlertText: a stalled machine is quoted its stall figure", () => {
    eq(cpuAlertText("critical", 93.4), "Severe CPU contention — stalled 93% of the last minute")
    eq(cpuAlertText("warn", 61), "High CPU contention — stalled 61% of the last minute")
})

// the bug this exists to avoid: "stalled 3% of the last minute" printed
// under a stat that is lit precisely because nothing is stalling
test("cpuAlertText: a merely pegged machine is not quoted a stall figure", () => {
    // the window is derived from stats_interval, so match the shape
    // rather than pinning a number this file does not own
    eq(/^Every core busy for the last \d+s$/.test(cpuAlertText("warn", 3)), true)
    eq(cpuAlertText("warn", null).includes("stalled"), false)
})

test("cpuAlertText: nothing to say when nothing is lit", () => {
    eq(cpuAlertText("", 99), "")
})

// the RAM tile quotes the stall figure from ELEVATED (2%) up — the
// band between an idle box (~0.3%) and the warning card's 5% that was
// previously invisible everywhere
test("ramStalledText: silent at rest and on a psi=0 kernel", () => {
    eq(ramStalledText(null), "")
    eq(ramStalledText(0), "")
    eq(ramStalledText(0.3), "") // idle
    eq(ramStalledText(MEM_PRESSURE_ELEVATED - 0.01), "")
})

test("ramStalledText: quotes the rounded figure from elevated upward", () => {
    eq(ramStalledText(MEM_PRESSURE_ELEVATED), "stalled 2%")
    eq(ramStalledText(4.4), "stalled 4%") // rounding matches the warning card
    eq(ramStalledText(5), "stalled 5%") // the band the card fires in, still quoted
    eq(ramStalledText(25), "stalled 25%")
})

test("twoDigitForm: every reading grown to two digits, fractions kept", () => {
    eq(twoDigitForm("CPU 8%"), "CPU 99%")
    eq(twoDigitForm("CPU 12%"), "CPU 12%")
    eq(twoDigitForm("CPU 100%"), "CPU 100%")
    eq(twoDigitForm("DISK 7%"), "DISK 99%")
    eq(twoDigitForm("AMD 0% 36°C"), "AMD 99% 36°C") // two digits keep their own: any two are as wide
    eq(twoDigitForm("AMD 0% 5°C"), "AMD 99% 99°C")
    eq(twoDigitForm("NV 61% 55.56°C"), "NV 61% 55.56°C")
    eq(twoDigitForm("NV 0% 42.93°C"), "NV 99% 42.93°C")
})

test("twoDigitForm: a digit that is part of a name is not a reading", () => {
    // the tag of a card on a box with two from one vendor
    eq(twoDigitForm("GPU0 1% 9°C"), "GPU0 99% 99°C")
    eq(twoDigitForm("GPU1 5% 100°C"), "GPU1 99% 100°C")
    eq(twoDigitForm("GPU2"), "GPU2")
})

test("padReadings: a one-digit reading gets a figure space, so numbers sit in a column", () => {
    const F = "\u2007"
    eq(padReadings("CPU 8%"), `CPU ${F}8%`)
    eq(padReadings("CPU 12%"), "CPU 12%") // two digits keep their own
    eq(padReadings("CPU 100%"), "CPU 100%")
    eq(padReadings("DISK 7%"), `DISK ${F}7%`)
    eq(padReadings("AMD 2% 40°C"), `AMD ${F}2% 40°C`) // each reading on its own
    eq(padReadings("AMD 5% 9°C"), `AMD ${F}5% ${F}9°C`)
    eq(padReadings("NV 0% 42.93°C"), `NV ${F}0% 42.93°C`)
    eq(padReadings("0.5 GHz"), `${F}0.5 GHz`) // a fraction belongs to its reading
    eq(padReadings("42.5°C"), "42.5°C") // and is not a reading of its own
})

test("padReadings: a digit that is part of a name is not a reading", () => {
    const F = "\u2007"
    eq(padReadings("GPU0 1% 9°C"), `GPU0 ${F}1% ${F}9°C`)
    eq(padReadings("GPU1 5% 100°C"), `GPU1 ${F}5% 100°C`)
    eq(padReadings("GPU2"), "GPU2")
})

test("padReadings, twoDigitForm: the column and its floor are the same shape", () => {
    // the floor (pinReadout) is the wider of the two, and they differ
    // only in what stands in a one-digit reading's first slot: a figure
    // space against a 9, the same width in the bar's face
    const F = "\u2007"
    for (let d = 0; d <= 9; d++) {
        const raw = `NV ${d}% 42.93°C`
        eq(padReadings(raw).replace(`${F}${d}`, "99"), twoDigitForm(raw))
    }
})
