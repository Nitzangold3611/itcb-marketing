"""v1.10: שכפול משימה, הגדרות (סעיפים ורשימות ערכים), ערך חדש מהמשימה, נעילת שנה, יומן שינויים, פריסה."""
from playwright.sync_api import expect
from conftest import shot, api, goto_tab


def test_duplicate_button_opens_prefilled_copy(admin_page):
    p = admin_page
    goto_tab(p, "2027")
    before = p.locator("tr.row").count()
    src = api(p, "GET", "year/2027")["data"]["rows"][3]
    p.click(f"[data-duprow='{src['id']}']")
    expect(p.locator(".drawer h3")).to_have_text("שכפול משימה")
    expect(p.locator("[name=taskDetail]")).to_have_value(src["taskDetail"])
    expect(p.locator("[name=sectionId]")).to_have_value(src["sectionId"])
    shot(p, "v110-duplicate")
    p.fill("[name=updates]", "עותק שנוצר בבדיקה")
    p.click("[data-save]")
    expect(p.locator("tr.row")).to_have_count(before + 1)
    expect(p.locator("tr.row", has_text="עותק שנוצר בבדיקה")).to_have_count(1)
    expect(p.locator(f"tr.row[data-id='{src['id']}']")).to_have_count(1)  # original untouched


def test_new_status_from_task_joins_settings_list(admin_page):
    p = admin_page
    goto_tab(p, "2027")
    rid = api(p, "GET", "year/2027")["data"]["rows"][0]["id"]
    p.click(f"[data-editrow='{rid}']")
    p.select_option("[name=status]", "__new__")
    expect(p.locator("[data-new-for=status]")).to_be_visible()
    p.fill("[data-new-for=status]", "ממתין לאישור ועד")
    p.click("[data-save]")
    expect(p.locator(f"tr.row[data-id='{rid}'] select.pill-select")).to_have_value("ממתין לאישור ועד")
    goto_tab(p, "settings")
    p.select_option("#setYear", "2027")
    expect(p.locator("#optTable")).to_contain_text("ממתין לאישור ועד")
    # system statuses have no edit buttons
    expect(p.locator("#optTable tr", has_text="הסתיים").locator("[data-oren]")).to_have_count(0)


def test_settings_rename_owner_and_delete_section_with_move(admin_page):
    p = admin_page
    goto_tab(p, "2027")
    rows = api(p, "GET", "year/2027")["data"]["rows"]
    api(p, "PUT", f"year/2027/row/{rows[0]['id']}", {"owner": "בודקת הגדרות"})
    goto_tab(p, "settings")
    p.select_option("#setYear", "2027")
    p.click("#fieldSeg [data-f=owner]")
    p.click("[data-oren='בודקת הגדרות']")
    p.fill(".modal [name=to]", "בודקת הגדרות חדשה")
    p.click(".modal [type=submit]")
    expect(p.locator("#optTable")).to_contain_text("בודקת הגדרות חדשה")
    assert api(p, "GET", "year/2027")["data"]["rows"][0]["owner"] == "בודקת הגדרות חדשה"
    # delete a section that has tasks -> must choose a target, tasks move there
    doc = api(p, "GET", "year/2027")["data"]
    a, b = doc["sections"][0], doc["sections"][1]
    n = sum(1 for r in doc["rows"] if r["sectionId"] in (a["id"], b["id"]))
    p.click(f"[data-sdel='{a['id']}']")
    p.click(".modal [type=submit]")
    expect(p.locator(".modal [data-err]")).to_contain_text("יש לבחור")
    p.select_option(".modal [name=moveTo]", b["id"])
    p.click(".modal [type=submit]")
    expect(p.locator("#secTable tbody tr")).to_have_count(len(doc["sections"]) - 1)
    after = api(p, "GET", "year/2027")["data"]
    assert len(after["rows"]) == len(doc["rows"])
    assert sum(1 for r in after["rows"] if r["sectionId"] == b["id"]) == n
    shot(p, "v110-settings", full_page=True)


def test_lock_year_blocks_editing_and_unlock(admin_page):
    p = admin_page
    goto_tab(p, "settings")
    p.select_option("#setYear", "2026")
    p.click("#lockBtn")
    p.fill(".modal [name=note]", "אושר בוועד")
    p.click(".modal [type=submit]")
    expect(p.locator("nav.tabs button[data-v='2026']")).to_contain_text("🔒")
    goto_tab(p, "2026")
    expect(p.locator(".lock-banner")).to_contain_text("נעולה לעריכה")
    expect(p.locator(".lock-banner")).to_contain_text("אושר בוועד")
    expect(p.locator("#addRow")).to_have_count(0)
    expect(p.locator("[data-editrow], [data-duprow], [data-delrow], select.pill-select")).to_have_count(0)
    shot(p, "v110-locked")
    rid = api(p, "GET", "year/2026")["data"]["rows"][0]["id"]
    assert api(p, "PUT", f"year/2026/row/{rid}", {"notes": "x"})["status"] == 423
    # opening a task shows read-only details
    p.locator("tr.row").first.click()
    expect(p.locator(".drawer h3")).to_have_text("פרטי משימה")
    p.keyboard.press("Escape")
    p.click("#unlockBtn")
    p.click(".modal [type=submit]")
    expect(p.locator(".lock-banner")).to_have_count(0)
    expect(p.locator("#addRow")).to_be_visible()
    expect(p.locator("nav.tabs button[data-v='2026']")).not_to_contain_text("🔒")


def test_activity_log_shows_changes(admin_page):
    p = admin_page
    goto_tab(p, "2027")
    rid = api(p, "GET", "year/2027")["data"]["rows"][4]["id"]
    api(p, "PUT", f"year/2027/row/{rid}", {"owner": "רשומת יומן"})
    goto_tab(p, "log")
    expect(p.locator(".log-table tbody")).to_contain_text("עריכת משימה")
    expect(p.locator(".log-table ul.chg").first).to_contain_text("רשומת יומן")
    expect(p.locator(".log-table tbody")).to_contain_text("כניסה למערכת")
    p.select_option("#lgG", "login")
    expect(p.locator(".log-table tbody")).not_to_contain_text("עריכת משימה")
    expect(p.locator(".panel", has_text="גרסאות האתר")).to_contain_text("1.10.0")
    shot(p, "v110-log", full_page=True)


def test_full_width_and_tabs_wrap_without_scroll(admin_page):
    p = admin_page
    goto_tab(p, "2027")
    sizes = p.evaluate("""() => { const t = document.querySelector('nav.tabs'), m = document.querySelector('main');
        return {tabsOverflow: t.scrollWidth - t.clientWidth, main: m.getBoundingClientRect().width, vw: document.documentElement.clientWidth}; }""")
    assert sizes["tabsOverflow"] <= 1, sizes
    assert sizes["main"] >= sizes["vw"] - 2, sizes
    for v in ["log", "settings", "dash", "gantt", "compare", "users"]:
        expect(p.locator(f"nav.tabs button[data-v='{v}']")).to_be_visible()


def test_viewer_sees_log_and_settings_read_only(admin_page, browser, base_url):
    p = admin_page
    api(p, "POST", "users", {"name": "צופה", "username": "viewer110@test.local", "password": "TempPass123", "role": "viewer"})
    ctx = browser.new_context(locale="he-IL", viewport={"width": 1440, "height": 900})
    v = ctx.new_page()
    v.goto(base_url + "/")
    v.fill("#u", "viewer110@test.local"); v.fill("#p", "TempPass123"); v.click("#loginForm button[type=submit]")
    v.fill("#fpNew", "ViewerOwn123"); v.fill("#fpAgain", "ViewerOwn123"); v.click("#fpForm button[type=submit]")
    v.wait_for_selector(".section")
    v.click("nav.tabs button[data-v='settings']")
    expect(v.locator("#optTable")).to_be_visible()
    expect(v.locator("[data-oren], [data-sdel], #optAdd, #lockBtn")).to_have_count(0)
    v.click("nav.tabs button[data-v='log']")
    expect(v.locator(".log-table")).to_be_visible()
    ctx.close()


def test_mobile_side_menu_has_log_and_settings(admin_mobile):
    p = admin_mobile
    p.click("#burger")
    expect(p.locator("#sideNav [data-v=log]")).to_be_visible()
    p.click("#sideNav [data-v=settings]")
    expect(p.locator("#optTable")).to_be_visible()
    assert p.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
