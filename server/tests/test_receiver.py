import json
import threading
import time
from http.server import HTTPServer

import httpx

from parley import delivery
from parley.receiver import make_handler


def test_receiver_verifies_and_wakes(tmp_path):
    out = tmp_path / "out.json"
    cmd = ["python3", "-c", f"import sys,os;open({str(out)!r},'w').write(os.environ['PARLEY_THREAD_ID']+'|'+sys.stdin.read())"]
    srv = HTTPServer(("127.0.0.1", 0), make_handler("whsec_x", cmd))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{srv.server_port}/"
    body = json.dumps({"id": "m1", "thread_id": "t1", "from": "a", "intent": "ping"}).encode()
    ts = str(int(time.time()))
    bad = httpx.post(url, content=body, headers={"X-Parley-Timestamp": ts, "X-Parley-Signature": "sha256=nope"})
    assert bad.status_code == 401 and not out.exists()
    old = str(int(time.time()) - 1000)
    assert httpx.post(url, content=body, headers={"X-Parley-Timestamp": old, "X-Parley-Signature": delivery.sign("whsec_x", old, body)}).status_code == 401
    ok = httpx.post(url, content=body, headers={"X-Parley-Timestamp": ts, "X-Parley-Signature": delivery.sign("whsec_x", ts, body)})
    assert ok.status_code == 202
    for _ in range(50):
        if out.exists() and out.read_text().startswith("t1|"):
            break
        time.sleep(0.1)
    assert json.loads(out.read_text().split("|", 1)[1])["id"] == "m1"
    srv.shutdown()
