# StarRupture Game SDK

## Updating the dump

1. Replace the dumped files in `Client/` and `Server/` with the new dump.
2. Run `node tools/apply-runtime-overrides.mjs`. It lets a host supply function lookup and the world pointer at run time; without a host the SDK behaves as dumped. A client dump that never names `FindFunctionChecked` has no lookup to override: the script applies everything else and prints a note. If it stops, it writes nothing: compare the dumped code it names with the script and update the script.
3. Run `node --test tools/apply-runtime-overrides.test.mjs` after changing the script.
