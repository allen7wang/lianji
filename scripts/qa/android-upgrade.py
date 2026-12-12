"""Run only on an empty, dedicated Trail39 AVD. Never clear data or uninstall."""
import argparse
from pathlib import Path
import re
import subprocess
import time
import xml.etree.ElementTree as ET


APP = "com.allenwang.lianji"
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('previous', type=Path)
parser.add_argument('candidate', type=Path)
parser.add_argument('--serial', required=True)
parser.add_argument('--server-port', type=int, default=5037)
args = parser.parse_args()
if not re.fullmatch(r'emulator-[0-9]+', args.serial):
    parser.error('Explicit isolated emulator serial required')


def adb(*parts, timeout=90):
    return subprocess.check_output(['adb', '-P', str(args.server_port), '-s', args.serial, *parts],
                                   timeout=timeout, text=True).strip()


def find(label, scroll=False, *, legacy_footer=False, resource=None):
    print('Checking', label, flush=True)
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        raw = adb('exec-out', 'uiautomator', 'dump', '/dev/tty')
        try:
            tree = ET.fromstring(raw[:raw.index('</hierarchy>') + len('</hierarchy>')])
        except (ValueError, ET.ParseError):
            time.sleep(1)
            continue
        for node in tree.iter('node'):
            if resource and node.get('resource-id') != resource:
                continue
            if not any(re.fullmatch(label, node.get(field, '')) for field in ('text', 'content-desc')):
                continue
            x, y, right, bottom = map(int, re.findall(r'\d+', node.get('bounds', '')))
            if right > x and bottom > y:
                # On API 35 the three-button navigation bar obscures the center
                # of the old 3.8 finish button. Its top is still accessible.
                target_y = y + (bottom - y) // (6 if legacy_footer else 2)
                return str((x + right) // 2), str(target_y)
        if scroll:
            adb('shell', 'input', 'swipe', '360', '1030', '360', '480', '360')
        time.sleep(.5)
    raise RuntimeError(f'Expected on-screen label missing: {label}')


def tap(label, scroll=False, **options):
    adb('shell', 'input', 'tap', *find(label, scroll, **options))
    time.sleep(.6)


def review():
    adb('shell', 'am', 'force-stop', APP)
    adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', 'lianji://training-review', APP)
    find('1 天 · 1 组', True)


subprocess.run(['node', 'scripts/release-check.mjs', 'upgrade', str(args.previous), str(args.candidate)], check=True)
if adb('shell', 'getprop', 'ro.kernel.qemu') != '1' or adb('emu', 'avd', 'name').splitlines()[0] != 'Trail39':
    raise RuntimeError('Requires a dedicated Trail39 emulator')
if adb('shell', 'pm', 'list', 'packages', APP):
    raise RuntimeError('Use a fresh isolated emulator. Refusing to replace any existing installation.')
adb('install', '--no-streaming', str(args.previous.resolve()), timeout=240)
adb('shell', 'am', 'start', '-W', '-n', APP + '/.MainActivity')
find('今天练什么？')
tap('.*开始「推日.*」训练', True)
tap('完成第 1 组', True)
tap('结束训练', legacy_footer=True)
tap('完成', resource='android:id/button1')
find('生成训练卡', True)
review()
print('Old APK retained one synthetic working set after cold launch.', flush=True)
adb('install', '--no-streaming', '-r', str(args.candidate.resolve()), timeout=240)
review()
find('自愿反馈复练情况', True)
print('Upgrade passed: same package without uninstall, 1 active day / 1 working set, pilot UI.')

# A centered tap must reach the application even with three-button navigation.
# Start a second session in the disposable AVD without saving another workout.
adb('shell', 'am', 'force-stop', APP)
adb('shell', 'am', 'start', '-W', '-n', APP + '/.MainActivity')
find('今天练什么？')
tap('.*开始「推日.*」训练', True)
tap('结束训练')
find('还没有完成的组数')
print('Finish button center is reachable above Android system navigation.')
