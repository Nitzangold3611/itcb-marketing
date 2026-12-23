"""v1.11: שכחתי סיסמה – קישור חד־פעמי במייל ובחירת סיסמה חדשה.

The test server captures the mail the function would send through Resend
(GET /__test/outbox), so the whole flow runs end to end without real email.
"""
import json
import re
import urllib.request

from playwright.sync_api import expect
from conftest import login, shot, ADMIN


def outbox(base_url):
    with urllib.request.urlopen(base_url + "/__test/outbox") as r:
        return json.loads(r.read())


def reset_link(mail):
    return re.search(r'href="([^"]+#reset=[\w-]+)"', mail["html"]).group(1)


def test_forgot_link_opens_form_with_email_prefilled(page, base_url):
    page.goto(base_url + "/")
    expect(page.locator("#forgotLink")).to_have_text("שכחתי סיסמה")
    page.fill("#u", "someone@test.local")
    page.click("#forgotLink")
    expect(page.locator("#forgotForm h1")).to_have_text("שכחתי סיסמה")
    expect(page.locator("#fgEmail")).to_have_value("someone@test.local")
    shot(page, "forgot-form")
    page.click("#fgBack")
    expect(page.locator("#u")).to_have_value("someone@test.local")


def test_unknown_email_gets_neutral_message(page, base_url):
    before = len(outbox(base_url))
    page.goto(base_url + "/")
    page.click("#forgotLink")
    page.fill("#fgEmail", "nobody@test.local")
    page.click("#forgotForm button[type=submit]")
    expect(page.locator("#fgOk")).to_contain_text("אם המייל רשום במערכת")
    assert len(outbox(base_url)) == before


def test_full_reset_flow_from_email_link(page, base_url):
    page.goto(base_url + "/")
    page.click("#forgotLink")
    page.fill("#fgEmail", ADMIN[0])
    page.click("#forgotForm button[type=submit]")
    expect(page.locator("#fgOk")).to_be_visible()
    expect(page.locator("#forgotForm button[type=submit]")).to_be_disabled()  # no resend spam
    shot(page, "forgot-sent")

    mails = [m for m in outbox(base_url) if m["to"] == [ADMIN[0]]]
    assert len(mails) == 1
    link = reset_link(mails[0])
    assert link.startswith(base_url + "/#reset="), link  # back to the address the user came from

    page.goto(link)
    expect(page.locator("#resetForm h1")).to_have_text("בחירת סיסמה חדשה")
    assert "#reset" not in page.url  # token removed from the address bar
    page.fill("#rsNew", "BrandNew123")
    page.fill("#rsAgain", "Mismatch123")
    page.click("#resetForm button[type=submit]")
    expect(page.locator("#rsErr")).to_have_text("הסיסמאות אינן תואמות")
    page.fill("#rsAgain", "BrandNew123")
    shot(page, "reset-form")
    page.click("#resetForm button[type=submit]")

    expect(page.locator("#loginOk")).to_contain_text("הסיסמה עודכנה")
    expect(page.locator("#u")).to_have_value(ADMIN[0])
    shot(page, "reset-done")

    login(page, base_url, ADMIN[0], ADMIN[1])
    expect(page.locator("#loginErr")).to_have_text("מייל או סיסמה שגויים")
    login(page, base_url, ADMIN[0], "BrandNew123")
    expect(page.locator(".section").first).to_be_visible()

    # the same link can't be used twice
    page.goto(base_url + "/")
    page.goto(link)
    page.fill("#rsNew", "Another1234")
    page.fill("#rsAgain", "Another1234")
    page.click("#resetForm button[type=submit]")
    expect(page.locator("#rsErr")).to_contain_text("אינו תקף")


def test_invalid_reset_link_offers_new_one(page, base_url):
    """A bad or used link shows a clear error and a way to ask for a new one."""
    page.goto(base_url + "/#reset=" + "x" * 43)
    expect(page.locator("#resetForm")).to_be_visible()
    page.fill("#rsNew", "Whatever123")
    page.fill("#rsAgain", "Whatever123")
    page.click("#resetForm button[type=submit]")
    expect(page.locator("#rsErr")).to_contain_text("אינו תקף")
    page.click("#rsForgot")
    expect(page.locator("#forgotForm")).to_be_visible()


def test_forgot_on_mobile(mobile_page, base_url):
    mobile_page.goto(base_url + "/")
    mobile_page.click("#forgotLink")
    expect(mobile_page.locator("#forgotForm button[type=submit]")).to_be_in_viewport()
    shot(mobile_page, "forgot-mobile")
