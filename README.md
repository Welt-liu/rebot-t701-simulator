# reBot · T701-HT WebAssembly 仿真

基于 HighTorque Robotics `T701-SDK/T701-HT_URDF` 中的双臂 URDF、惯量、关节限位和 STL 模型。MuJoCo 在浏览器内执行物理计算，Three.js 显示模型。仿真无需 ROS、Python、硬件 SDK、串口或机械臂。仓库自带 URDF 和已压缩的 STL 网格，可独立构建。

## 启动

在本目录运行，构建需要 Node.js 20 或更高版本。

```bash
npm ci
npm run build
npm start
```

打开 [http://127.0.0.1:8080](http://127.0.0.1:8080)，使用支持 WebAssembly 和 WebGL 2 的浏览器。`PORT=8081 npm start` 可修改端口。构建完成后，`dist/` 可直接交给静态 HTTP 服务，`.wasm` 文件应以 `application/wasm` 提供。页面运行时资源全部由同一服务提供。

## 操作

- 仿真场景铺满视窗，控制和状态以浮层卡片显示。点击「笛卡尔控制」标题可展开或收起双臂面板。窄屏默认收起面板。
- 点击夹爪上的控制球或用视窗中的「左臂 / 右臂」选择操作侧。「平移」模式可拖动轴、平面或球心，「旋转」模式可拖动旋转环。球表示目标，虚线连接目标和实际末端。拖动场景空白处旋转视角，滚动缩放。
- 实时位置面板仅显示左右臂末端的 XYZ 坐标（米），相对基座坐标系；不显示目标输入、姿态输入或应用按钮。末端参考点取夹指前端中心，沿 J7 局部 +X 偏移 0.190 m。
- 拖动控制球或旋转环设置目标；暂停时可预设目标，单步推进 2 ms，或继续跟踪。归零会复位双臂和仿真时钟。拖动控制球会退出演示。目标长时间无法继续接近时，该臂保持当前位姿。

每个物理步根据末端位姿误差生成笛卡尔速度，再用 MuJoCo 夹爪雅可比和阻尼最小二乘解算关节速度。关节限位和速度限制参与求解，关节速度积分为带速度前馈的位置 PD 指令。该控制为局部跟踪，物理仿真处理接触。接触使用简化的 STL 凸包，夹爪为固定几何。

界面参考 Microduck simulator：黑色场景、直角描边浮层、绿色操作按钮与复古终端文字，所有强调色统一为绿色；地面使用绿色网格。机器人以左臂材质为参考，左右对应连杆共用颜色、粗糙度和金属度，保证对称配色。


## 界面 / Interface

reBot 绿色标识；所有强调色为绿色。中英文在同一位置每 3 秒轮换，切换时加入轻微 CRT 闪烁；文字区域固定尺寸。系统开启减少动态效果时，仅保留直接换字。实时位置面板显示双臂 XYZ，无目标输入框。

在线演示：[reBot T701 Simulator](https://welt-liu.github.io/rebot-t701-simulator/)

## GitHub Pages

`main` 保存源码，`gh-pages` 保存 `npm run build` 生成的静态内容。Pages 使用 `gh-pages` 分支根目录；所有资源使用相对路径，支持项目子路径。

## 模型与依赖许可

机器人 URDF 和网格来自 HighTorque Robotics，采用 MIT 许可，见 `licenses/T701-SDK.txt`。Three.js（MIT）和 MuJoCo（Apache-2.0）的许可随构建结果保存在 `dist/licenses/`。UI 视觉参考 Pollen Robotics Microduck simulator，未复制其代码或媒体资源。
