# launchd サンプル (macOS)

収集ランナーを macOS で定期実行するサンプルです。
方法論の全体は `SCHEDULING.md` を参照してください。

- `com.fanza-dlsite-library.collection.plist` — 週1回 (月曜 10:30) に
  ランナーを起動する LaunchAgent のサンプル

導入:

```sh
# plist 内の /path/to/... を自分の環境に直してから
cp com.fanza-dlsite-library.collection.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.fanza-dlsite-library.collection.plist
launchctl list | grep fanza-dlsite-library
```

注意:

- LaunchAgent はログイン中のみ動きます。スリープ中に時刻を過ぎた
  場合は、復帰後にまとめて実行されます
- python3 のパスは環境で異なります (`which python3` で確認)。
  フルパスで書くこと
- 拡張メタ収集を毎日回す場合は、ラベルを変えた plist をもう1つ作り、
  `StartCalendarInterval` を Hour/Minute のみにし、引数に
  `--limit 20` を追加してください
