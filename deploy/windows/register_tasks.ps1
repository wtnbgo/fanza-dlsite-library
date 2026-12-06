# 統合蔵書ライブラリ: 収集ランナーを Windows タスクスケジューラに登録する
#
# 使い方:
#   1. 下の $RepoDir と $Python を自分の環境に合わせて直す
#   2. PowerShell でこのスクリプトを実行する (管理者権限は通常不要)
#   3. 登録後はタスクスケジューラ (taskschd.msc) で
#      「FanzaLibraryRefresh」「FanzaLibraryEnrich」が見える
#
# 解除: schtasks /Delete /TN FanzaLibraryRefresh /F (Enrich も同様)
# 詳細は SCHEDULING.md と同フォルダの README.md を参照。

$RepoDir = "C:\path\to\fanza-dlsite-library"   # ← clone 先に変更すること
$Python  = "python"                              # ← 必要なら py や絶対パスに

# 再取得: 毎週月曜 10:30
schtasks /Create /TN "FanzaLibraryRefresh" /SC WEEKLY /D MON /ST 10:30 `
    /TR "`"$Python`" collector\run_collection.py --once" `
    /SD 2026/01/05 /F | Out-Host

# 拡張メタ収集: 毎日 21:30 に最大20件ずつ
schtasks /Create /TN "FanzaLibraryEnrich" /SC DAILY /ST 21:30 `
    /TR "`"$Python`" collector\run_collection.py --once --limit 20" `
    /F | Out-Host

Write-Host ""
Write-Host "登録しました。注意:"
Write-Host " - schtasks の簡易登録では作業ディレクトリを指定できません。"
Write-Host "   ランナーはデータディレクトリを環境変数 LIBRARY_DATA_DIR か"
Write-Host "   既定値 (app\data) で解決するため、タスクの「開始 (オプション)」"
Write-Host "   に $RepoDir を設定することを推奨します (タスクのプロパティで編集)。"
Write-Host " - 既定ではログオン中のみ実行されます。就寝中などに動かしたい"
Write-Host "   場合はタスクのプロパティで「ユーザーがログオンしているか"
Write-Host "   どうかに関わらず実行する」を選んでください。"
