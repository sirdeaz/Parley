import hashlib, hmac, time

from parley import cli, delivery


def test_hermes_v2_headers_match_hermes_scheme():
    # Hermes generic V2: hex HMAC-SHA256 of "<ts>.<body>" under X-Webhook-Signature-V2
    ts, body = str(int(time.time())), b"{}"
    want = hmac.new(b"whsec_x", ts.encode() + b"." + body, hashlib.sha256).hexdigest()
    assert delivery.sign("whsec_x", ts, body) == "sha256=" + want


def test_plan_has_no_localhost_assumption():
    url, cmds = cli.hermes_plan("hermes", "parley", "https://h.example:8644/", "https://p.example", "pty_t", "whsec_s")
    assert url == "https://h.example:8644/webhooks/parley"
    assert "PARLEY_URL=https://p.example" in cmds[1] and "whsec_s" in cmds[0]
