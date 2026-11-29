/*
 * 網站設定：一般不需要改。
 * owner / repo 留空時，會從 GitHub Pages 網址（帳號.github.io/repo/）自動判斷。
 */
window.SCHEDULE_CONFIG = {
  owner: 'Downwindnature',  // GitHub 帳號
  repo: 'schedule',         // 放這個網站的 repo
  branch: 'main',           // 資料存放的分支
  path: 'schedule.json',    // 資料檔
  pollSeconds: 90           // 頁面開著時，多久自動抓一次最新資料（秒）
};
