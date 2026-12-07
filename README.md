# 微聊

一个简洁的社交网站：加好友、聊天、语音/视频通话、朋友圈。纯色扁平设计，无渐变、无冗余按钮。

## 本地运行

```bash
npm install
npm start
```

打开 [http://localhost:3000](http://localhost:3000)

注册两个账号（最好用两个浏览器，或一个开普通窗口一个开无痕窗口）即可体验互加好友、实时聊天和通话。

内置测试账号（密码均为 `123456`）：

- `xiaoming` / 小明
- `xiaohong` / 小红

## 部署到线上（Render + GitHub）

1. 推送本仓库到 GitHub
2. 在 [Render](https://dashboard.render.com) 新建 Web Service，选择该仓库，Render 会读取 `render.yaml` 自动配置（Node 22，`npm install && npm start`）
3. 平台自带 HTTPS，满足 WebRTC 通话要求
4. 注意：免费档磁盘是临时的，重新部署后聊天记录和注册账号会清空；需要持久化可升级付费档挂载磁盘

## 技术栈

- Node.js + Express（HTTP 与静态页面）
- Socket.IO（实时消息、在线状态、通话信令）
- node:sqlite（数据存储，零外部数据库依赖）
- WebRTC（语音/视频点对点直连）
- 原生 HTML/CSS/JS（无框架，样式完全可控）

## 目录结构

```
server.js          后端：API + Socket.IO + 通话信令
public/index.html  登录/注册页
public/app.html    主应用（聊天/通讯录/朋友圈/我）
public/css/style.css  全部样式（扁平纯色）
public/js/app.js   前端逻辑
uploads/           用户上传的图片
weiliao.db         SQLite 数据文件（自动生成）
```
