# systemd サンプル (Linux)

ユーザーサービス + タイマーで収集ランナーを定期実行するサンプルです。
方法論の全体は `SCHEDULING.md` を参照してください。

| ファイル | 用途 |
|---|---|
| `library-collection-refresh.service` / `.timer` | 再取得を週1回 |
| `library-collection-enrich.service` / `.timer` | 拡張メタ収集を毎日少しずつ |

導入:

```sh
# clone 先に合わせて各 .service の WorkingDirectory を直してから
cp library-collection-*.service library-collection-*.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now library-collection-refresh.timer
systemctl --user enable --now library-collection-enrich.timer
```

確認:

```sh
systemctl --user list-timers | grep library-collection
journalctl --user -u library-collection-refresh.service
```

注意:

- ユーザーサービスはログイン中のみ動きます。ログアウト後も動かしたい
  場合は `loginctl enable-linger <ユーザー名>` を検討してください
- ランナーはロックファイルで多重起動を防ぐので、タイマーが重なっても
  二重取り込みにはなりません
