"""Local browser acceptance of an exported mobile web build, using a clean profile."""
import json
import os
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

DIST = Path("dist").resolve()
OUT = Path(".expo/qa")
BASE = "/lianji-web/"


class Serve(SimpleHTTPRequestHandler):
    def translate_path(self, path):
        relative = urlsplit(path).path.removeprefix(BASE).lstrip("/")
        file = (DIST / relative).resolve()
        return str(file if file.is_relative_to(DIST) and file.is_file() else DIST / "index.html")

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        super().end_headers()

    def log_message(self, *args):
        pass


def check(browser, url, width, height, mode):
    context = browser.new_context(viewport={"width": width, "height": height}, has_touch=True,
                                  is_mobile=True, accept_downloads=True, color_scheme=mode)
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.set_default_timeout(12000)

    def see(text):
        page.get_by_text(text, exact=False).last.wait_for()

    def tap(text):
        page.get_by_text(text, exact=True).last.tap()

    def snapshot(name):
        page.wait_for_timeout(220)
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        page.screenshot(path=OUT / f"{name}-{width}.png")

    def download_feedback():
        with page.expect_download() as download:
            tap("下载反馈文件")
        return json.loads(download.value.path().read_text(encoding="utf-8"))

    try:
        page.goto(url)
        tap("定制首周训练")
        tap("半马")
        see("展示符合当前器械")
        tap("健身房")
        see("半马专项力量")
        snapshot("starter")
        tap("预览首周日历")
        see("排期预览 · 2 次")
        tap("确认排入日历")
        see("新增 2 次")
        page.goto(url + "program-builder?mode=starter")
        tap("预览并试练第一天")
        tap("开始这次试练")
        see("训练进行中")
        page.get_by_label("完成第 1 组", exact=True).first.tap()
        page.wait_for_timeout(450)
        tap("结束训练")
        page.locator("dialog button").filter(has_text="完成").last.click()
        see("生成训练卡")
        page.goto(url + "training-review")
        see("下载 PNG 训练卡")
        snapshot("training-review")
        tap("首练起 28 天")
        see("首个 28 天尚未结束")
        with page.expect_download() as download:
            tap("下载 PNG 训练卡")
        image = download.value.path().read_bytes()
        assert image.startswith(bytes.fromhex("89504e470d0a1a0a"))
        (OUT / f"card-{width}.png").write_bytes(image)
        tap("自愿反馈复练情况")
        field = page.get_by_label("参加试点的日期", exact=True)
        field.fill("2099-12-31")
        see("不能晚于今天")
        field.fill(page.evaluate("new Date().toLocaleDateString('sv-SE')"))
        see("新学员 · 首周第二次训练")
        with page.expect_download() as pilot:
            tap("下载复练反馈")
        assert json.loads(pilot.value.path().read_text(encoding="utf-8")) == dict(
            schema="trail.pilot.progress.v1", cohort="new",
            secondSession=None, secondDay=None, week4Return=None)
        page.get_by_label("曾导入或补记旧训练", exact=True).tap()
        with page.expect_download() as old:
            tap("下载复练反馈")
        assert json.loads(old.value.path().read_text(encoding="utf-8")) == dict(
            schema="trail.pilot.progress.v1", cohort="history")
        tap("清空并关闭")
        tap("自愿反馈复练情况")
        assert not field.input_value()
        tap("清空并关闭")
        tap("反馈 Pro 体验")
        see("拟议买断价 ¥68")
        snapshot("pro")
        page.goto(url + "pro-survey?offer=98")
        see("拟议买断价 ¥98")
        tap("还要考虑")
        tap("四周对照")
        expected = dict(schema="trail.pro.survey.v1", offerCNY=98, choice="还要考虑", benefit="四周对照")
        assert download_feedback() == expected
        page.get_by_label("附四周摘要", exact=True).tap()
        expected["firstFourWeeks"] = dict(activeDays=[1, None, None, None], week4Return=None)
        assert download_feedback() == expected
        snapshot("feedback")
        tap("清空本页答案")
        assert page.get_by_label("下载反馈文件").last.is_disabled()
        assert not errors, errors
        print("Passed", width, mode)
    finally:
        context.close()


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    assert (DIST / "index.html").is_file(), "Run the Expo web export and scripts/prepare-web.mjs first."
    with ThreadingHTTPServer(("127.0.0.1", 0), Serve) as server, sync_playwright() as pw:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        browser = pw.chromium.launch(executable_path=os.getenv("CHROME") or None)
        try:
            for options in [(375, 812, "light"), (320, 740, "dark")]:
                check(browser, f"http://127.0.0.1:{server.server_port}{BASE}", *options)
        finally:
            browser.close()
            server.shutdown()
