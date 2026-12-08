#!/usr/bin/env python3
import sys
import json
import base64
import hashlib
import hmac
import urllib.request
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

HKDF_INFO_MAP = {
    "image": b"WhatsApp Image Keys",
    "video": b"WhatsApp Video Keys",
    "ptv": b"WhatsApp Video Keys",
    "audio": b"WhatsApp Audio Keys",
    "document": b"WhatsApp Document Keys",
    "sticker": b"WhatsApp Sticker Keys",
}

def hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int) -> bytes:
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    t = b""
    okm = b""
    counter = 1
    while len(okm) < length:
        t = hmac.new(prk, t + info + bytes([counter]), hashlib.sha256).digest()
        okm += t
        counter += 1
    return okm[:length]

def parse_media_key(raw_key) -> bytes:
    if raw_key is None:
        return b""
    if isinstance(raw_key, bytes):
        return raw_key
    if isinstance(raw_key, str):
        s = raw_key.strip()
        if not s:
            return b""
        return base64.b64decode(s)
    if isinstance(raw_key, dict):
        if isinstance(raw_key.get("data"), list):
            return bytes(int(x) & 0xFF for x in raw_key["data"])
        num_items = []
        for k, v in raw_key.items():
            if str(k).isdigit() and isinstance(v, (int, float)):
                num_items.append((int(k), int(v) & 0xFF))
        if num_items:
            num_items.sort(key=lambda pair: pair[0])
            return bytes(val for _, val in num_items)
        nums = [int(v) & 0xFF for v in raw_key.values() if isinstance(v, (int, float))]
        if nums:
            return bytes(nums)
    if isinstance(raw_key, list):
        return bytes(int(x) & 0xFF for x in raw_key if isinstance(x, (int, float)))
    return b""

def download_bytes(url: str) -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "Origin": "https://web.whatsapp.com",
            "Referer": "https://web.whatsapp.com/",
            "User-Agent": "WhatsApp/2.2412.54 Mozilla/5.0",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return resp.read()

def main():
    try:
        raw_input = sys.stdin.read()
        if not raw_input:
            raise ValueError("Empty input")
        payload = json.loads(raw_input)
        media_kind = payload.get("mediaKind", "image")
        media_key = parse_media_key(payload.get("mediaKey"))
        url = payload.get("url") or ""
        direct_path = payload.get("directPath") or ""

        if not media_key:
            raise ValueError("Missing mediaKey for Python bridge")

        if not url.startswith("http") and direct_path:
            dp = direct_path if direct_path.startswith("/") else "/" + direct_path
            url = "https://mmg.whatsapp.net" + dp

        if not url.startswith("http"):
            raise ValueError("No valid URL")

        enc_data = download_bytes(url)
        if len(enc_data) <= 10:
            raise ValueError("Downloaded data too short")

        info = HKDF_INFO_MAP.get(media_kind, b"WhatsApp Image Keys")
        expanded = hkdf_sha256(media_key, b"\x00" * 32, info, 112)
        iv = expanded[:16]
        cipher_key = expanded[16:48]
        mac_key = expanded[48:80]
        ciphertext = enc_data[:-10]
        mac_tag = enc_data[-10:]

        expected_mac = hmac.new(mac_key, iv + ciphertext, hashlib.sha256).digest()[:10]
        if not hmac.compare_digest(expected_mac, mac_tag):
            raise ValueError("Media MAC verification failed")

        cipher = Cipher(algorithms.AES(cipher_key), modes.CBC(iv))
        decryptor = cipher.decryptor()
        padded = decryptor.update(ciphertext) + decryptor.finalize()
        pad_len = padded[-1]
        if 1 <= pad_len <= 16 and all(b == pad_len for b in padded[-pad_len:]):
            plaintext = padded[:-pad_len]
        else:
            raise ValueError("Invalid PKCS7 padding after decryption")

        sys.stdout.write(base64.b64encode(plaintext).decode("ascii"))
    except Exception as exc:
        sys.stderr.write(str(exc))
        sys.exit(1)

if __name__ == "__main__":
    main()
