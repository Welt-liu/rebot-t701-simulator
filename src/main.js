import { CartesianControl, poseFields } from './cartesian.js';
import { JOINTS_PER_ARM, loadSimulation } from './simulation.js';
import { createViewport } from './viewport.js';
import { persistRuntime } from './cache.js';

const get = (id) => document.getElementById(id);
const play = get('play');
const step = get('step');
const reset = get('reset');
const demo = get('demo');
const camera = get('camera');
const cartesianPanel = get('cartesian-panel');
const compactScene = matchMedia('(max-width: 820px), (max-height: 550px)');
const runtime = get('runtime');
const loading = get('loading');
const axes = ['X', 'Y', 'Z'];
const armButtons = [get('gizmo-left'), get('gizmo-right')];
const modeButtons = [get('gizmo-translate'), get('gizmo-rotate')];

cartesianPanel.open = !compactScene.matches;
compactScene.addEventListener('change', () => { cartesianPanel.open = !compactScene.matches; });

function markSelected(buttons, active) {
  buttons.forEach((button, index) => button.setAttribute('aria-pressed', String(index === active)));
}

function setBilingual(element, chinese, english) {
  const pair = document.createElement('span');
  pair.className = 'bilingual';
  for (const [text, language, className] of [[chinese, 'zh-CN', 'bilingual-zh'], [english, 'en', 'bilingual-en']]) {
    const label = document.createElement('span');
    label.className = className;
    label.lang = language;
    label.textContent = text;
    pair.append(label);
  }
  element.replaceChildren(pair);
}

function displayValue(value, index) {
  const precision = index < 3 ? 4 : 1;
  return (Math.abs(value) < 0.5 * 10 ** -precision ? 0 : value).toFixed(precision);
}

async function main() {
  const simulation = await loadSimulation();
  const cartesian = new CartesianControl(simulation);
  const viewport = createViewport(get('viewport'), simulation, compactScene, {
    onTarget: dragTarget, onSelect: (arm) => markSelected(armButtons, arm),
  });
  let playing = true;
  let demonstration = null;
  let bank = 0;
  let lastFrame = null;
  let lastReadout = -Infinity;

  const panels = ['左臂', '右臂'].map((name, arm) => {
    const panel = get('arm-panel').content.firstElementChild.cloneNode(true);
    setBilingual(panel.querySelector('h3'), name, arm === 0 ? 'Left' : 'Right');
    panel.setAttribute('aria-label', `${name}实时位置 / ${arm === 0 ? 'Left' : 'Right'} live position`);
    const rows = axes.map((axis) => {
      const row = get('pose-row').content.firstElementChild.cloneNode(true);
      const output = row.querySelector('output');
      row.querySelector('.pose-axis').textContent = axis;
      output.setAttribute('aria-label', `${name} ${axis} 实时位置（米） / ${arm === 0 ? 'Left' : 'Right'} ${axis} position (m)`);
      panel.querySelector('.position-fields').append(row);
      return { output };
    });
    get('arm-controls').append(panel);
    return { rows, status: panel.querySelector('.arm-status'), goal: null };
  });

  function setStatus(arm, message, state = '') {
    const { status } = panels[arm];
    if (status.textContent !== message) status.textContent = message;
    status.dataset.state = state;
  }

  function capture(arm, message = '就绪 / Ready') {
    cartesian.hold(arm);
    panels[arm].goal = null;
    const pose = cartesian.pose(arm);
    viewport.tcp.setPose(arm, pose);
    setStatus(arm, message);
  }

  function dragTarget(arm, pose) {
    queueTarget(arm, pose);
  }

  function queueTarget(arm, target) {
    if (stopDemo()) capture(1 - arm);
    panels[arm].goal = { ...target, best: Infinity, lastProgress: simulation.data.time, reached: false };
    setStatus(arm, playing ? '正在前往目标 / Moving to target' : '目标已排队 / Target queued', 'active');
  }

  function updateReadout() {
    panels.forEach(({ rows, goal }, arm) => {
      const pose = cartesian.pose(arm);
      poseFields(pose).slice(0, 3).forEach((value, index) => { rows[index].output.value = displayValue(value, index); });
      if (!goal) return;

      const distance = pose.position.distanceTo(goal.position);
      const angle = goal.orientation ? pose.orientation.angleTo(goal.orientation) : 0;
      const error = distance + 0.2 * angle;
      const time = simulation.data.time;
      if (distance <= 0.004 && angle <= Math.PI / 90) {
        if (!goal.reached) setStatus(arm, '已到达目标 / Target reached', 'active');
        goal.reached = true;
        goal.best = error;
        goal.lastProgress = time;
      } else if (goal.reached || error < goal.best - 0.0007) {
        if (goal.reached) setStatus(arm, playing ? '正在前往目标 / Moving to target' : '目标已暂停 / Target paused', 'active');
        goal.reached = false;
        goal.best = error;
        goal.lastProgress = time;
      } else if (time - goal.lastProgress >= 2.5) {
        cartesian.hold(arm);
        panels[arm].goal = null;
        setStatus(arm, '未到达，已保持当前位姿 / Target not reached; holding position', 'error');
      }
    });
    get('time').value = simulation.data.time.toFixed(3);
    get('contacts').value = String(simulation.data.ncon);
  }

  function setPlaying(value) {
    playing = value;
    bank = 0;
    lastFrame = null;
    setBilingual(play, playing ? '暂停' : '继续', playing ? 'Pause' : 'Resume');
    step.disabled = playing;
    panels.forEach(({ goal }, arm) => {
      if (goal && !goal.reached) setStatus(arm, playing ? '正在前往目标 / Moving to target' : '目标已暂停 / Target paused', 'active');
    });
  }

  function stopDemo() {
    if (!demonstration) return false;
    demonstration = null;
    demo.setAttribute('aria-pressed', 'false');
    setBilingual(demo, '演示轨迹', 'Demo');
    cartesian.hold(0);
    cartesian.hold(1);
    return true;
  }

  function trackGoals() {
    panels.forEach(({ goal }, arm) => {
      if (goal) cartesian.track(arm, goal);
    });
  }

  function runTicks(count) {
    if (demonstration) {
      const { since, initial } = demonstration;
      const elapsed = simulation.data.time - since;
      const ramp = Math.min(elapsed / 1.5, 1);
      for (const [arm, side] of [[0, 1], [1, -1]]) {
        const t = 1.35 * elapsed + arm * 0.8;
        const pose = [
          -0.28 + 0.28 * Math.sin(t),
          side * (0.43 + 0.10 * Math.sin(t)),
          side * 0.2 * Math.sin(t),
          -0.65 + 0.2 * Math.cos(t),
          0.23 * Math.sin(t),
          0.18 * Math.cos(t),
          0.55 + 0.31 * Math.sin(t),
        ];
        pose.forEach((angle, index) => {
          const joint = arm * JOINTS_PER_ARM + index;
          simulation.setTarget(joint, initial[joint] + ramp * (angle - initial[joint]));
        });
      }
    }
    simulation.step(count, demonstration ? undefined : trackGoals);
    if (demonstration) panels.forEach((_, arm) => viewport.tcp.setPose(arm, cartesian.pose(arm)));
  }

  play.addEventListener('click', () => setPlaying(!playing));
  step.addEventListener('click', () => {
    runTicks(1);
    viewport.render();
    updateReadout();
  });
  reset.addEventListener('click', () => {
    stopDemo();
    simulation.reset();
    panels.forEach((_, arm) => capture(arm));
    bank = 0;
    lastFrame = null;
    viewport.render();
    updateReadout();
  });
  demo.addEventListener('click', () => {
    if (stopDemo()) {
      panels.forEach((_, arm) => capture(arm));
      return;
    }
    const qpos = simulation.data.qpos;
    demonstration = { since: simulation.data.time, initial: simulation.joints.map((joint) => qpos[joint.qpos]) };
    panels.forEach((panel, arm) => {
      panel.goal = null;
      setStatus(arm, '演示中 / Demo running', 'active');
    });
    demo.setAttribute('aria-pressed', 'true');
    setBilingual(demo, '停止演示', 'Stop demo');
    setPlaying(true);
  });
  camera.addEventListener('click', () => { viewport.resetView(); viewport.render(); });
  armButtons.forEach((button, arm) => button.addEventListener('click', () => viewport.tcp.select(arm)));
  ['translate', 'rotate'].forEach((mode, index) => modeButtons[index].addEventListener('click', () => {
    if (viewport.tcp.setMode(mode)) markSelected(modeButtons, index);
  }));
  document.addEventListener('visibilitychange', () => { lastFrame = null; bank = 0; });

  function frame(now) {
    const dt = lastFrame === null ? 0 : Math.min((now - lastFrame) / 1000, 0.05);
    lastFrame = now;
    if (playing) bank += dt;
    const count = Math.floor(bank / simulation.timestep);
    if (count > 0) {
      bank -= count * simulation.timestep;
      runTicks(count);
    }
    viewport.render(count > 0);
    if (now - lastReadout >= 66) {
      lastReadout = now;
      updateReadout();
    }
    requestAnimationFrame(frame);
  }

  for (const button of [play, reset, demo, camera, ...armButtons, ...modeButtons]) button.disabled = false;
  get('timestep').value = (simulation.timestep * 1000).toFixed(1);
  get('gravity').value = String(simulation.model.opt.gravity[2]);
  runtime.textContent = `MuJoCo ${simulation.version} · WASM`;
  runtime.parentElement.dataset.state = 'ready';
  loading.hidden = true;
  panels.forEach((_, arm) => capture(arm));
  updateReadout();
  requestAnimationFrame(frame);
  requestAnimationFrame(() => {
    performance.mark('t701:interactive');
    window.__t701CacheReady = persistRuntime().catch((error) => console.warn('Runtime cache unavailable:', error));
  });
}

main().catch((error) => {
  runtime.textContent = '仿真初始化失败 / Simulation initialization failed';
  runtime.parentElement.dataset.state = 'error';
  loading.dataset.error = '';
  loading.textContent = `无法启动仿真 / Unable to start simulation. ${error.message ?? error}`;
  console.error(error);
});
