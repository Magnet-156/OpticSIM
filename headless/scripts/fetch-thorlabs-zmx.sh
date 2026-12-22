#!/bin/bash
# Download the Thorlabs stock-lens .zmx files used for the vendor-part checks
# (tests/vendor-thorlabs.test.mjs) into DIR, from the links on each product
# page's "(ZMX)" support document (www.thorlabs.com/item/<part>).
#   scripts/fetch-thorlabs-zmx.sh DIR
# Thorlabs' files carry their own notice ("for information only, not for
# manufacturing"); they are not redistributed with this package.
# Each file is checked against the SHA256 recorded on 22 October 2026; a
# different hash means Thorlabs has revised the file, which is reported.
# Schott's official glass catalogue (for SF5/SF10) is installed as
# SCHOTT.AGF, the catalogue name the lens files' GCAT record uses. Hoya's
# (FD10, AC254-060-A) must be added by hand as HOYA.AGF: from Hoya's data
# download page (the version with obsolete glasses), or from a vendor
# installation's Glasscat folder. www.hoya-opticalworld.com did not respond
# when this script was written.
set -u
dir="${1:?usage: fetch-thorlabs-zmx.sh DIR}"
mkdir -p "$dir"
base=https://media.thorlabs.com/globalassets/items
while read -r part path hash; do
  [ -z "$part" ] && continue
  out="${dir:?}/$part.zmx"
  code=$(curl -sS -L --max-time 60 -A "Mozilla/5.0" -o "$out" -w '%{http_code}' "$base/$path")
  if [ "$code" != 200 ]; then rm -f "$out"; echo "failed  $part (HTTP $code)"; continue; fi
  got=$(shasum -a 256 "$out" | cut -d' ' -f1)
  if [ "$got" = "$hash" ]; then echo "ok      $part"; else echo "changed $part (sha256 $got; recorded $hash)"; fi
done <<'EOF'
LA1951 l/la/la1/la1951/3245-s03.zmx 5aabfbea915142a7c5389e0e497a40fb094780df0100dd55511650249f8d999d
LA1805 l/la/la1/la1805/3246-s03.zmx f3ea280cffd93e7844b632141d78043303824e84c7dcddfca36392240acd11e7
LA1027 l/la/la1/la1027/3247-s03.zmx 755e05fa8f079acd3fe8f119a335566f25db84e203e99850d3546ba650b13fe6
LA1422 l/la/la1/la1422/3248-s03.zmx 8653121f4e119488b4a03f5e7f48fd2216e4defa24c36e4b6525aac3e8dd4b09
LA1131 l/la/la1/la1131/3249-s03.zmx 11280534edf728e38efc89296cf4f1c65378c738e7882f4fb0ef74be9fb64601
LA1134 l/la/la1/la1134/3250-s03.zmx d6218514d8babdf86a1d84ee55d49bb0ada489927783cc1522369ec5a9f6d139
LA1608 l/la/la1/la1608/3251-s03.zmx c831bb8176d2404317379913937d38d18cd852c07854a719ba31a3dcd3715d01
AC254-030-A a/ac/ac2/ac254-030-a/20522-s03.zmx d23f9e657119fcf3b22bc6ecb8874346e188d6b3d768077f06d31974a6a582bd
AC254-035-A a/ac/ac2/ac254-035-a/20523-s03.zmx 3bfb5562db8db31a4c575b7bcfc4b8ed0f9670218fc0a0fd18001208c7bc7e1e
AC254-040-A a/ac/ac2/ac254-040-a/20524-s03.zmx 91142d31ffc5fd757daa08f82f2b4bdf49ace547a6d76b91be9b3f1593c2ab8e
AC254-045-A a/ac/ac2/ac254-045-a/20525-s03.zmx 986d05b5323a51b4322268a82d6d395d8021d51c62c0b6fe599d83b9a01ab270
AC254-050-A a/ac/ac2/ac254-050-a/20526-s03.zmx b2a99b46e6feff466a1d63ba4d87bb5ff39f67f5430003c54a5a025d509d2652
AC254-060-A a/ac/ac2/ac254-060-a/20527-s03.zmx 19585dfc7b80ba8ff91adfd17fde1dee92b9ec44878090624e7010240a651dbc
AC254-075-A a/ac/ac2/ac254-075-a/20528-s03.zmx ee326148a876bcae11ecc14b7e4a7405e217f573bcef65fb2ba161ff523dd805
AC254-080-A a/ac/ac2/ac254-080-a/TTN005486-s03.zmx 1fb8a845131d212fb8d63f09dcc9e0191c95bb1d13714570c29fedd5f4734a75
AC254-100-A a/ac/ac2/ac254-100-a/20529-s03.zmx 2a4949b2a9b59902fd48888084f310286e6dde7a3277e7db52408021477a736e
EOF

# Schott "Optical glass overview glass types (AGF format)", from
# https://www.schott.com/en-gb/products/optical-glass-p1000267 (downloads).
zip_url='https://media.schott.com/api/public/content/a79c07aa61da4c05a2c0bbab93d09a7f?v=3b65e351&download=true'
zip_hash=448c1ae62ed661f4e6e5e20fe5c30ddefeed9187fe4b5786a848e2bec7ef6047
entry='schott glasses preferred and special June-2025-B.AGF'
agf_hash=657e8c97718faee9a5b58e6308eb9608f94f991a0cb0ac5f5cc69c9e8e540371
tmp=$(mktemp -d)
if curl -sS -L --max-time 60 -A "Mozilla/5.0" -o "$tmp/schott.zip" "$zip_url" && [ "$(shasum -a 256 "$tmp/schott.zip" | cut -d' ' -f1)" = "$zip_hash" ]; then
  unzip -p "$tmp/schott.zip" "$entry" > "${dir:?}/SCHOTT.AGF"
  if [ "$(shasum -a 256 "${dir:?}/SCHOTT.AGF" | cut -d' ' -f1)" = "$agf_hash" ]; then echo "ok      SCHOTT.AGF"; else echo "changed SCHOTT.AGF (unexpected content)"; fi
else
  echo "skipped SCHOTT.AGF (download failed or Schott has revised the archive; check the downloads page)"
fi
rm -rf "${tmp:?}"

