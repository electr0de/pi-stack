import asyncio
from urllib.parse import urlparse
from aiohttp import web
from camoufox.async_api import AsyncCamoufox

_browser = None
_camoufox = None
_browser_lock = asyncio.Lock()
_warmed_origins = set()


async def get_browser():
    global _browser, _camoufox
    async with _browser_lock:
        if _browser is not None and _browser.is_connected():
            return _browser
        if _camoufox is not None:
            try:
                await _camoufox.__aexit__(None, None, None)
            except Exception:
                pass
        _camoufox = AsyncCamoufox(headless=True)
        _browser = await _camoufox.__aenter__()
        return _browser


async def handle_health(_request):
    return web.json_response({"ok": True})


async def handle_content(request):
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "invalid json"}, status=400)

    url = body.get("url")
    if not url:
        return web.json_response({"error": "url is required"}, status=400)

    goto_options = body.get("gotoOptions") or {}
    cookies = body.get("cookies") or []
    extra_headers = body.get("setExtraHTTPHeaders") or {}
    referer = body.get("referer")
    warmup = body.get("warmup")

    browser = await get_browser()
    context = await browser.new_context()
    try:
        if extra_headers:
            await context.set_extra_http_headers({str(k): str(v) for k, v in extra_headers.items()})
        if cookies:
            await context.add_cookies(cookies)
        page = await context.new_page()
        if warmup and isinstance(warmup, dict) and warmup.get("url"):
            parsed = urlparse(warmup["url"])
            origin_key = f"{parsed.scheme}://{parsed.netloc}"
            if origin_key not in _warmed_origins:
                try:
                    await page.goto(
                        warmup["url"],
                        wait_until=warmup.get("waitUntil", "domcontentloaded"),
                        timeout=int(warmup.get("timeout", 15000)),
                    )
                    dwell_ms = int(warmup.get("dwellMs", 1500))
                    if dwell_ms > 0:
                        await asyncio.sleep(dwell_ms / 1000.0)
                    _warmed_origins.add(origin_key)
                except Exception:
                    pass

        goto_kwargs = {
            "wait_until": goto_options.get("waitUntil", "networkidle"),
            "timeout": int(goto_options.get("timeout", 15000)),
        }
        if referer:
            goto_kwargs["referer"] = referer
        await page.goto(url, **goto_kwargs)
        html = await page.content()
        return web.Response(text=html, content_type="text/html")
    finally:
        await context.close()


app = web.Application()
app.router.add_get("/health", handle_health)
app.router.add_post("/content", handle_content)

if __name__ == "__main__":
    web.run_app(app, host="0.0.0.0", port=3000)
