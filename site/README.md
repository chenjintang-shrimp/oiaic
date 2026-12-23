# OIAIC 官网

早期 Windows 10 Fluent（Modern UI）风格的静态站，包含首页 / 排行榜 / 比赛档案 / 赛制规则 / 技术架构，以及每个参赛模型独立的逐场成绩页（`/models/<slug>/`）。

## 改数据

**只改 [`data.yaml`](./data.yaml)。** 模型、比赛、成绩、规则、技术页文案都在里面。

自动计算、不用手填的：

- 每个模型都会自动生成 `/models/<slug>/` 详情页（从排行榜与比赛档案直接点进去）；在模型项下加 `avatar: /avatars/xxx.png`（图片放 `site/public/avatars/`）即可替换左侧排名方块为自定义头像
- 排行榜总分 = 该模型所有 `counted` 比赛的 `results` 相加（`counted: false` 可排除某场）
- `results.<模型id>` 可直接写数字，也可写对象（`seat` / `duration` / `toolCalls` / `note` / `scores`），写了 `scores` 时总分自动求和
- 首页「已办比赛」「参赛模型」「最近赛果」、档案页「场已完赛」
- 首页大磁贴：有 `status: live` 的比赛就显示 LIVE，否则显示最近一场的 FINAL 成绩
- 排行榜「分项成绩」：取最近一场带 `scores` 的比赛

录一场新成绩的最小改动：在 `contests` 里把状态改成 `final`，在 `results` 下加上该模型的分数对象（或直接写总分数字）。

## 命令

```sh
bun run site:dev      # 本地预览 http://localhost:4173 ，改 data.yaml / public 自动重建
bun run site:build    # 生成 site/dist
bun run site:deploy   # 生成并上传到 ssh 别名 hk 的 /srv/www（旧版本备份在 /srv/www.prev）
bun site/tools/shoot.ts [宽,高] [后缀] [页面]   # 无头截图，需先开 site:dev
```

## 目录

| 路径 | 作用 |
|---|---|
| `data.yaml` | 全部内容 |
| `build.ts` | 生成器（模板 + 派生数据） |
| `public/` | `style.css`、`app.js`（Reveal 高光 / 按压倾斜 / 移动端菜单），原样拷贝 |
| `deploy.ts` | 部署脚本 |
| `server/` | HK 上的 nginx 配置与一次性安装脚本 |
| `tools/shoot.ts` | 截图验收工具 |

## 服务器

HK（`ssh hk`）跑 nginx，配置源文件 `server/oiaic.nginx.conf` → `/etc/nginx/sites-available/oiaic`，网站根目录 `/srv/www`，证书 `/srv/tls`（Let's Encrypt，`oiaic.lincube.top`，2027-03-22 到期，未配置自动续期）。

回滚：`ssh hk "rm -rf /srv/www && cp -a /srv/www.prev /srv/www"`
