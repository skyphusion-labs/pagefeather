# Which database routes does the packed CLI expose?

For #3829, use a trusted Pagefeather npm archive and its independently recorded SHA-256. The script executes code from that package. It needs Node and tar. It makes no provider calls.

```sh
node research/engine-matrix/matrix.mjs "$ARCHIVE" "$EXPECTED_SHA256" > matrix.json
```

A mismatch stops before extraction. Schema 1 records the version, digest, command decisions by edge/database/verb and route decisions by edge/database/mode/provider. Attach uses a null provider. Create tests every advertised provider plus one unknown. An SQLite site can provision its own database without either flag. Check the add command separately.

The 0.7.2 controls pin selected allowed and refused combinations independently of the projections. The output describes the resolver only. It does not execute the parser, test credentials or establish hosted support. Hosted and upstream evidence stay null. Keep separate measurements tied to the archive digest and the exact target configuration.
