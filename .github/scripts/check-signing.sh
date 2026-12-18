#!/usr/bin/env bash
# Checks the decoded upload keystore against the signing secrets and says which one
# is wrong. Never prints a password. Inputs: $1 = keystore path; env KS_PASS, KEY_ALIAS, KEY_PASS.
set -u
KS="$1"
fail=0
err() { echo "::error::$1"; fail=1; }
note() { echo "  - $1"; }

echo "Checking signing secrets…"

# Stray spaces / line breaks pasted into a secret are a common cause.
for v in KS_PASS KEY_ALIAS KEY_PASS; do
  val="${!v}"
  case "$v" in KS_PASS) name=ANDROID_KEYSTORE_PASSWORD;; KEY_ALIAS) name=ANDROID_KEY_ALIAS;; KEY_PASS) name=ANDROID_KEY_PASSWORD;; esac
  if [ "$val" != "$(printf '%s' "$val" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')" ]; then
    err "$name starts or ends with a space or line break. Edit the secret and remove it."
  fi
done

size=$(stat -c %s "$KS" 2>/dev/null || echo 0)
if [ "$size" -lt 500 ]; then
  err "ANDROID_KEYSTORE_BASE64 decodes to only $size bytes, so it is not a full keystore. Copy the whole base64 text again (base64 -w0 ehatud-upload.jks)."
  exit 1
fi
note "keystore file: $size bytes, sha256sum $(sha256sum "$KS" | cut -c1-16)…  (compare: sha256sum ehatud-upload.jks)"

out=$(keytool -list -keystore "$KS" -storepass "$KS_PASS" 2>&1)
if [ $? -ne 0 ]; then
  if echo "$out" | grep -qi "password was incorrect"; then
    err "ANDROID_KEYSTORE_PASSWORD does not open this keystore (wrong password, or the base64 is from a different keystore)."
  else
    err "The keystore could not be read: $(echo "$out" | grep -v '^Picked up' | head -1). Check ANDROID_KEYSTORE_BASE64."
  fi
  exit 1
fi
note "ANDROID_KEYSTORE_PASSWORD opens the keystore: OK"
type=$(echo "$out" | sed -n 's/^Keystore type: //p')
note "keystore type: ${type:-unknown}"

if ! keytool -list -keystore "$KS" -storepass "$KS_PASS" -alias "$KEY_ALIAS" >/dev/null 2>&1; then
  n=$(echo "$out" | grep -c "PrivateKeyEntry")
  err "ANDROID_KEY_ALIAS is not in this keystore. It has $n key(s); the alias you used in keytool -alias (e.g. ehatud-upload) must match exactly, same letter case."
  exit 1
fi
note "ANDROID_KEY_ALIAS found: OK"

# keytool ignores -keypass for PKCS12, so test the key password the way the build does.
jdir=$(mktemp -d)
cat > "$jdir/KeyCheck.java" <<'JAVA'
import java.io.FileInputStream;
import java.security.KeyStore;
public class KeyCheck {
  public static void main(String[] a) throws Exception {
    KeyStore ks = KeyStore.getInstance(new java.io.File(a[0]), System.getenv("KS_PASS").toCharArray());
    try { if (ks.getKey(System.getenv("KEY_ALIAS"), System.getenv("KEY_PASS").toCharArray()) == null) System.exit(3); }
    catch (java.security.UnrecoverableKeyException e) { System.exit(2); }
  }
}
JAVA
java "$jdir/KeyCheck.java" "$KS" >/dev/null 2>&1; rc=$?
rm -rf "$jdir"
if [ $rc -ne 0 ]; then
  if [ "$KEY_PASS" != "$KS_PASS" ] && [ "${type^^}" = "PKCS12" ]; then
    err "ANDROID_KEY_PASSWORD is wrong. This is a PKCS12 keystore, so it must be exactly the same as ANDROID_KEYSTORE_PASSWORD."
  else
    err "ANDROID_KEY_PASSWORD does not unlock the key (check code $rc)."
  fi
  exit 1
fi
note "ANDROID_KEY_PASSWORD unlocks the key: OK"

[ $fail -eq 0 ] && echo "All signing secrets match the keystore." || exit 1
