# Test fixtures

- `achromat_55278.zmx` and `LICENSE-ray-optics.txt` are copies of the public fixture from ray-optics commit bcef48ce3a83479b8eb1d18d4c97540513dcb421 (BSD 3-Clause; see the licence and the supplier notices inside the file). SHA256 of the prescription: c148e9ce20e4216004e5a6f66a9d36da232c277ff4201e7612d01475435fcc07.

It is used for decoding and metrics-parity tests (a UTF-16 mounted achromat pair with three wavelengths). It is not claimed as an external-solver-equivalent simulation benchmark.

- `thorlabs-354710-c.zmx` is a byte-identical copy of `website-v48/tests/fixtures/thorlabs-354710-c.zmx`, originally a ZMX test file from the same ray-optics commit (BSD 3-Clause, `LICENSE-ray-optics.txt`; the supplier's notice inside the file says it is for information only, not for manufacturing). SHA256: 721ab4b62f3bb9f1fc8192191964240f7e76bca9003c70b8d4bba6ad371293a6.

It is a real vendor download (a Thorlabs moulded asphere in LightPath D-ZK3M with a BK7 window, UTF-16 with vendor POPS/COAT/system records). `tests/component.test.mjs` uses it to check record auditing, exact prescription transfer and the refusal of the unresolved D-ZK3M glass. No other vendor files are included: `tests/helpers/vendor-zmx.mjs` generates synthetic vendor-style files (made-up `SYN-*` parts and a made-up AGF glass) for everything else.
