import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import hmac
import http.client
import json
from pathlib import Path
import tempfile
import time
import unittest
from zipfile import ZipFile

from distribution import Distribution


class DistributionTest(unittest.TestCase):
    def test_admin_and_delivery(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            key = b"test-only-signing-key"
            code = "123456"
            root.joinpath("code.key").write_bytes(key)
            digest = hmac.new(key, code.encode(), hashlib.sha256).hexdigest()
            root.joinpath("registry.json").write_text(json.dumps({digest: "03"}))
            authorization = b"route-admin:local-test"
            root.joinpath("admin.sha256").write_text(hashlib.sha256(authorization).hexdigest())
            root.joinpath("android").mkdir()
            archive = root / "android/03.zip"
            with ZipFile(archive, "w") as output:
                output.writestr("profiles.json", json.dumps({"profiles": [{"id": "example-xhttp"}]}))
                output.writestr("example-xhttp.json", "dummy-profile")
            fields = dict(at=str(time.time()), path="/route.apk", method="GET", status="200",
                          sent="100", length="100", complete="OK", browser="a"*32, system="Android")
            entries = [fields, {**fields, "status": "206"}, {**fields, "sent": "2"}, {**fields, "method": "HEAD"}]
            root.joinpath("downloads.log").write_text("".join(json.dumps(e)+"\n" for e in entries))
            backend = Distribution(root, ("127.0.0.1", 0), root)
            with backend, ThreadPoolExecutor(max_workers=1) as pool:
                pool.submit(backend.serve_forever)
                def request(method, path, body=None, token=None):
                    connection = http.client.HTTPConnection(*backend.server_address, timeout=2)
                    headers = {"Authorization": "Basic " + base64.b64encode(token).decode()} if token else {}
                    try:
                        connection.request(method, path, json.dumps(body) if body is not None else None, headers=headers)
                        result = connection.getresponse()
                        return result.status, result.read(), result.headers
                    finally:
                        connection.close()
                try:
                    self.assertEqual(request("GET", "/admin/")[0], 401)
                    self.assertEqual(request("GET", "/admin/", token=b"route-admin:wrong")[0], 401)
                    legacy = {"code": code, "platform": "android"}
                    device = {"id": "ed73a438-de00-454d-90ff-0c6e28b343cf", "model": "<QATest>", "version": "0.7"}
                    self.assertEqual(request("POST", "/v1/profiles", legacy)[:2], (200, archive.read_bytes()))
                    for _ in range(2):
                        self.assertEqual(request("POST", "/v1/profiles", {**legacy, "device": device})[0], 200)
                    self.assertEqual(request("POST", "/v1/profiles", {**legacy, "code": "000000"})[0], 401)
                    status, page, headers = request("GET", "/admin/", token=authorization)
                    self.assertEqual(status, 200)
                    self.assertIn("frame-ancestors 'none'", headers["Content-Security-Policy"])
                    self.assertEqual(headers["Cache-Control"], "no-store")
                    self.assertIn(b"&lt;QATest&gt;", page)
                    self.assertNotIn(device["id"].encode(), page)
                    self.assertNotIn(b"dummy-profile", page)
                    self.assertIn("Полных файлов 1 · частичных ответов 1 · браузеров 1".encode(), page)
                    events, bundles, devices, total = backend.snapshot()
                    self.assertEqual((total, len(devices), devices[0][5]), (3, 1, 2))
                finally:
                    backend.shutdown()


if __name__ == "__main__":
    unittest.main()
