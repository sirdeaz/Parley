"""Ask: new tabs always get the current page, so the browser must ask before reusing index.html."""
import pytest
from fastapi.testclient import TestClient

from parley.main import app


@pytest.fixture()
def web(tmp_path, monkeypatch):
    (tmp_path / "assets").mkdir()
    (tmp_path / "setup").mkdir()
    (tmp_path / "setup" / "hermes-bot-chat.py").write_text("import argparse\n")
    (tmp_path / "index.html").write_text('<script type="module" src="/assets/index-BpSE44DX.js"></script>')
    (tmp_path / "assets" / "index-BpSE44DX.js").write_text("export {}")
    monkeypatch.setenv("PARLEY_WEB_DIR", str(tmp_path))
    return TestClient(app)


@pytest.mark.parametrize("path", ["/", "/index.html", "/reset?token=x"])
def test_index_is_revalidated_by_the_browser(web, path):
    r = web.get(path)
    assert r.status_code == 200 and "index-BpSE44DX.js" in r.text
    assert r.headers["cache-control"] == "no-cache"


# Request: a guide's message points an agent at a file Parley serves, and the agent must get that file or nothing.
def test_a_setup_file_is_served_as_itself_and_a_missing_one_is_not_the_page(web):
    r = web.get("/setup/hermes-bot-chat.py")
    assert r.status_code == 200 and r.text == "import argparse\n" and r.headers["cache-control"] == "no-cache"
    assert web.get("/setup/gone.py").status_code == 404
    assert web.get("/setup/..%2Findex.html").status_code == 404
