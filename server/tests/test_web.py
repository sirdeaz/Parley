"""Ask: new tabs always get the current page, so the browser must ask before reusing index.html."""
import pytest
from fastapi.testclient import TestClient

from parley.main import app


@pytest.fixture()
def web(tmp_path, monkeypatch):
    (tmp_path / "assets").mkdir()
    (tmp_path / "index.html").write_text('<script type="module" src="/assets/index-BpSE44DX.js"></script>')
    (tmp_path / "assets" / "index-BpSE44DX.js").write_text("export {}")
    monkeypatch.setenv("PARLEY_WEB_DIR", str(tmp_path))
    return TestClient(app)


@pytest.mark.parametrize("path", ["/", "/index.html", "/reset?token=x"])
def test_index_is_revalidated_by_the_browser(web, path):
    r = web.get(path)
    assert r.status_code == 200 and "index-BpSE44DX.js" in r.text
    assert r.headers["cache-control"] == "no-cache"
