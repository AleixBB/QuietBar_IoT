import json
import urllib.request

for url in [
    "https://zenodo.org/api/records/4060432",
    "https://zenodo.org/api/records/4060432/files",
]:
    try:
        req = urllib.request.Request(url, headers={
            "User-Agent": "Mozilla/5.0", "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=60) as r:
            data = json.loads(r.read().decode())
        if isinstance(data, dict) and "files" in data:
            for f in data["files"]:
                print(f["key"], f["size"], f["checksum"])
        else:
            for e in data.get("entries", []):
                print(e["key"], e["size"], e["checksum"])
        break
    except Exception as e:
        print(url, "->", e)
