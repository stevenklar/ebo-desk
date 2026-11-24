# Extract the app keys

Use this when the EBO HOME app changes its keys (login fails with "sign error").

1. Download the EBO HOME app (`com.enabot.ebox.intl`) as `.xapk` or `.apk`.
2. Unzip it and get `lib/armeabi-v7a/libeboSignature.so` (in `config.armeabi_v7a.apk`).
3. Run (needs `pip install unicorn pyelftools`):

   ```
   python -I emu_keys.py path\to\libeboSignature.so 3 0 > keys_raw.txt
   ```

   `3 0` = production, international (what the app uses). Other values give wrong keys.
4. In `keys_raw.txt`: `bodyEncryptKeyS2` = `payload_key`, `headerAccessKeySecret` = `sign_key`.
5. Put them in a file (`payload_key=...` / `sign_key=...` lines) and run
   `cargo run --example import_keys -- that-file`. Then delete both files.

Never commit or share the keys.
