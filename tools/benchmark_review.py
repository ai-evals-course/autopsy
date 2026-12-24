"""Time local reviews against disposable τ²-bench and ResolveBench demo copies."""

import argparse
import math
import statistics
import time
from http.client import HTTPConnection

from playwright.sync_api import sync_playwright


def milliseconds(start):
    return round(1000 * (time.perf_counter() - start), 1)


def report(name, samples):
    print(
        name,
        "n",
        len(samples),
        "median ms",
        statistics.median(samples),
        "p95 ms",
        sorted(samples)[math.ceil(len(samples) * 0.95) - 1],
        flush=True,
    )


def http_benchmark(port):
    for path in (
        "traces.json",
        "traces.json?outcome=fail",
        "traces/tr_8af1f410.json",
        "open-codes.json",
    ):
        conn = HTTPConnection("127.0.0.1", port, timeout=30)
        try:
            samples = []
            for _ in range(21):
                start = time.perf_counter()
                conn.request("GET", "/d/tau2bench/" + path)
                response = conn.getresponse()
                assert response.status == 200
                response.read()
                samples.append(milliseconds(start))
            report(path, samples[1:])
        finally:
            conn.close()


def review(page, base):
    start = time.perf_counter()
    page.goto(base + "/ui/?dataset=resolve", wait_until="domcontentloaded")

    def button(name):
        return page.get_by_role("button", name=name, exact=True).first

    button("tr_f7cce097").click()
    target = page.locator('[data-turn="2"] .tool-body').last
    target.select_text()
    target.dispatch_event("mouseup")
    button("Annotate selection").click()
    note = page.get_by_placeholder("Note on Turn 2…")
    note.fill("Escalation was rejected as prohibited at turn 2.")
    with page.expect_response(
        lambda r: r.url.endswith("/resolve/annotations") and r.request.method == "POST"
    ) as saved:
        note.press("Control+Enter")
    note_id = saved.value.json()["annotation_id"]
    try:
        card = (
            page.locator(".nb-note-card")
            .filter(has_text="Escalation was rejected as prohibited")
            .first
        )
        card.wait_for()
        annotation = milliseconds(start)
        with page.expect_response(lambda r: r.url.endswith("/resolve/queue")) as found:
            card.get_by_text("Find similar", exact=True).click()
        hits = found.value.json()["hits"]
        assert len(hits) == 10
        page.locator(".nb-cell.is-highlighted").filter(
            has_text="PROHIBITED TOOL CALLED"
        ).first.wait_for()
        recurrence = milliseconds(start)
        correct = 0
        for hit in hits:
            detail = page.request.get(
                base + "/d/resolve/traces/" + hit["trace_id"] + ".json"
            ).json()
            correct += any(
                "PROHIBITED TOOL CALLED" in sp["content"] and sp["name"] == "escalate_to_human"
                for t in detail["turns"]
                if t["turn"] == hit["turn"]
                for sp in t["spans"]
            )
        return annotation, recurrence, correct
    finally:
        assert page.request.delete(base + "/api/v1/datasets/resolve/annotations/" + note_id).ok


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8420)
    parser.add_argument("--chromium")
    args = parser.parse_args()
    base = f"http://127.0.0.1:{args.port}"
    http_benchmark(args.port)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=args.chromium)
        try:
            readings = []
            for _ in range(5):
                page = browser.new_page(viewport={"width": 1400, "height": 950})
                try:
                    readings.append(review(page, base))
                finally:
                    page.close()
            report("Open to saved annotation (5 actions)", [r[0] for r in readings])
            report("Open to second occurrence (6 actions)", [r[1] for r in readings])
            print("Exact marker at retrieved turn / 10", [r[2] for r in readings], flush=True)
            page = browser.new_page()
            page.goto(base + "/ui/?dataset=tau2bench")
            page.get_by_text("tr_8af1f410", exact=True).first.wait_for()
            calls = []
            page.on(
                "request",
                lambda r: (
                    calls.append(r.url)
                    if "traces.json" in r.url or "open-codes.json" in r.url
                    else None
                ),
            )
            page.get_by_label("Search traces", exact=True).press_sequentially("refund", delay=75)
            page.wait_for_timeout(1700)
            print("Search requests", len(calls))
            page.goto(base + "/ui/?dataset=tau2bench")
            ids = [
                r["trace_id"]
                for r in page.request.get(base + "/d/tau2bench/traces.json").json()["rows"][:21]
            ]
            page.get_by_text(ids[0], exact=True).click()
            page.locator(".nb-row").first.wait_for()
            samples = []
            for tid in ids[1:]:
                start = time.perf_counter()
                page.keyboard.press("j")
                page.get_by_text(tid, exact=True).first.wait_for()
                page.locator(".nb-row").first.wait_for()
                samples.append(milliseconds(start))
            report("J to visible reader", samples)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
