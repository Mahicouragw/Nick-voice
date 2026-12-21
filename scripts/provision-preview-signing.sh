#!/usr/bin/env bash
# One-time provisioning. Never rotate or overwrite the key for an installed app.
set -euo pipefail
umask 077
repo='Mahicouragw/Nick-voice'
secret='NICK_VOICE_SIGNING_BUNDLE'
root="$(git rev-parse --show-toplevel)"
pin="$root/app/signing-certificate.sha256"
if [[ -e "$pin" ]]; then
  echo 'Signing certificate pin already exists. Refusing to replace an existing identity.' >&2
  exit 1
fi
# Fail before generating a key if the GitHub connection cannot manage repository secrets.
secret_names="$(gh api "repos/$repo/actions/secrets?per_page=100" --paginate --jq '.secrets[].name')"
if grep -Fxq "$secret" <<< "$secret_names"; then
  echo 'Signing secret already exists. Refusing to rotate or overwrite it.' >&2
  exit 1
fi
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
openssl rand -hex 32 > "$work/password"
openssl req -x509 -newkey rsa:3072 -sha256 -days 9125 -nodes \
  -keyout "$work/key.pem" -out "$work/certificate.pem" \
  -subj '/CN=Nick Voice Preview/O=Nick Voice' >/dev/null 2>&1
openssl pkcs12 -export -name nickvoice -inkey "$work/key.pem" -in "$work/certificate.pem" \
  -out "$work/signing.p12" -passout "file:$work/password"
openssl x509 -in "$work/certificate.pem" -outform DER | openssl dgst -sha256 -r | cut -d ' ' -f 1 > "$work/certificate.sha256"
python3 - "$work" <<'PY'
import base64, json, pathlib, sys
p = pathlib.Path(sys.argv[1])
secret = {"pkcs12": base64.b64encode((p / "signing.p12").read_bytes()).decode("ascii"),
          "password": (p / "password").read_text().strip()}
(p / "bundle.json").write_text(json.dumps(secret, separators=(",", ":")))
PY
# A single secret is set atomically; never print its value or pass it on the command line.
gh secret set "$secret" --repo "$repo" < "$work/bundle.json"
cp "$work/certificate.sha256" "$pin"
echo "Signing identity provisioned. Public certificate SHA-256: $(cat "$pin")"
echo 'Commit the public certificate pin. Do not rerun this script to create a replacement key.'
