import loadMujoco from '../vendor/mujoco/mujoco.js';

export const FLOOR_HEIGHT = -0.004;
export const JOINTS_PER_ARM = 7;
const TIMESTEP = 0.002;
export const JOINT_SPEED_LIMIT = 1;
const MAX_REFERENCE_LEAD = 0.055;
// Both J7 meshes have their jaw tips at local X ≈ 0.198 m, centered in Y and Z.
const GRIPPER_TIP_OFFSET = [0.190, 0, 0];
const STIFFNESS = [80, 80, 55, 55, 28, 16, 12];
const DAMPING = [10, 10, 6, 5, 2.5, 1.1, 0.7];
const ARMATURE = [0.025, 0.025, 0.011, 0.010, 0.004, 0.002, 0.002];
const modelUrl = new URL('../models/T701-HT.urdf', import.meta.url);
const meshUrl = (name) => new URL(`../models/meshes/${encodeURIComponent(name)}`, import.meta.url);
const wasmUrl = new URL('../vendor/mujoco/mujoco.wasm', import.meta.url);

function vector(element, attribute, fallback) {
  return element?.hasAttribute(attribute)
    ? element.getAttribute(attribute).trim().split(/\s+/).map(Number)
    : fallback;
}

async function fetchAsset(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url.pathname} (HTTP ${response.status})`);
  return response;
}

async function fetchBinary(url) {
  if (typeof DecompressionStream === 'function') {
    try {
      const packed = await fetchAsset(new URL(`${url.href}.gzbin`));
      const bytes = new Uint8Array(await packed.arrayBuffer());
      // Some static hosts transparently decode gzip. Accept either representation.
      if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes.buffer;
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      return await new Response(stream).arrayBuffer();
    } catch (error) {
      console.warn('Compressed resource unavailable; using original:', url.pathname, error);
    }
  }
  return (await fetchAsset(url)).arrayBuffer();
}

async function loadRuntime() {
  performance.mark('t701:wasm-start');
  const options = typeof DecompressionStream === 'function'
    ? { wasmBinary: new Uint8Array(await fetchBinary(wasmUrl)) } : {};
  const mujoco = await loadMujoco(options);
  performance.mark('t701:wasm-ready');
  return mujoco;
}

async function loadModelAssets() {
  performance.mark('t701:models-start');
  const response = await fetchAsset(modelUrl);
  const document = new DOMParser().parseFromString(await response.text(), 'application/xml');
  const robot = document.documentElement;
  if (robot.localName !== 'robot') throw new Error('无法解析 T701-HT URDF');

  const meshNames = new Set();
  for (const mesh of robot.querySelectorAll('mesh[filename]')) {
    const name = mesh.getAttribute('filename').split('/').at(-1);
    mesh.setAttribute('filename', name);
    meshNames.add(name);
  }

  const visuals = Array.from(robot.querySelectorAll('link > visual')).map((visual) => ({
    body: visual.parentElement.getAttribute('name'),
    mesh: visual.querySelector('mesh').getAttribute('filename'),
    xyz: vector(visual.querySelector('origin'), 'xyz', [0, 0, 0]),
    rpy: vector(visual.querySelector('origin'), 'rpy', [0, 0, 0]),
    scale: vector(visual.querySelector('mesh'), 'scale', [1, 1, 1]),
    rgba: vector(visual.querySelector('color'), 'rgba', [0.86, 0.89, 0.92, 1]),
  }));

  const joints = [];
  for (const side of ['l', 'r']) {
    for (let index = 0; index < JOINTS_PER_ARM; index += 1) {
      const name = `A_${side}_joint${index + 1}_link`;
      const joint = robot.querySelector(`joint[name="${name}"][type="revolute"]`);
      const limit = joint?.querySelector('limit');
      const [lower, upper, effort] = ['lower', 'upper', 'effort'].map((key) =>
        Number(limit?.getAttribute(key) ?? NaN),
      );
      if (![lower, upper, effort].every(Number.isFinite) || lower >= upper || effort <= 0) {
        throw new Error(`URDF 缺少有效的关节或限位: ${name}`);
      }
      joints.push({ name, index, lower, upper, effort });
    }
  }

  const compiler = robot.querySelector('mujoco > compiler');
  compiler.removeAttribute('meshdir');
  compiler.setAttribute('discardvisual', 'true');
  compiler.setAttribute('fusestatic', 'false');

  const meshes = new Map(await Promise.all(Array.from(meshNames, async (name) => [
    name, await fetchBinary(meshUrl(name)),
  ])));
  performance.mark('t701:models-ready');
  return { robot, joints, visuals, meshes };
}

export async function loadSimulation() {
  const [mujoco, { robot, joints, visuals, meshes }] = await Promise.all([
    loadRuntime(), loadModelAssets(),
  ]);
  performance.mark('t701:compile-start');
  const model = compileModel(mujoco, new XMLSerializer().serializeToString(robot), meshes, joints);
  performance.mark('t701:compile-ready');
  return new Simulation(mujoco, model, joints, visuals, meshes);
}

function compileModel(mujoco, urdf, meshes, joints) {
  const vfs = new mujoco.MjVFS();
  try {
    for (const [name, data] of meshes) vfs.addBuffer(name, new Uint8Array(data));
    const spec = mujoco.parseXMLString(urdf, vfs);
    try {
      spec.option.timestep = TIMESTEP;
      spec.option.integrator = mujoco.mjtIntegrator.mjINT_IMPLICITFAST.value;

      const floor = mujoco.mjs_addGeom(mujoco.mjs_findBody(spec, 'world'), mujoco.mjs_getSpecDefault(spec));
      mujoco.mjs_setName(floor.element, 'ground');
      floor.type = mujoco.mjtGeom.mjGEOM_PLANE;
      floor.pos[2] = FLOOR_HEIGHT;
      floor.size.set([2, 2, 0.1]);

      for (const { name, index } of joints) {
        const joint = mujoco.mjs_asJoint(mujoco.mjs_findElement(spec, mujoco.mjtObj.mjOBJ_JOINT, name));
        joint.armature = ARMATURE[index];
      }

      // The shoulder mount and the nested wrist parts intersect once represented
      // as convex hulls, including at the model's zero pose.
      for (const side of ['l', 'r']) {
        const gripper = mujoco.mjs_findBody(spec, `${side}_joint7_link`);
        const tip = mujoco.mjs_addSite(gripper, mujoco.mjs_getSpecDefault(spec));
        mujoco.mjs_setName(tip.element, `${side}_gripper_tip`);
        tip.pos.set(GRIPPER_TIP_OFFSET);

        for (const [first, second] of [
          ['base_link', `${side}_joint1_link`],
          [`${side}_joint5_link`, `${side}_joint7_link`],
        ]) {
          const exclude = mujoco.mjs_addExclude(spec);
          exclude.bodyname1 = first;
          exclude.bodyname2 = second;
        }
      }

      return mujoco.mj_compile(spec, vfs);
    } finally {
      spec.delete();
    }
  } finally {
    vfs.delete();
  }
}

export class Simulation {
  constructor(mujoco, model, joints, visuals, meshes) {
    this.mujoco = mujoco;
    this.model = model;
    this.data = new mujoco.MjData(model);
    this.version = mujoco.mj_versionString();
    this.timestep = TIMESTEP;
    this.meshes = meshes;
    const id = (kind, name) => {
      const result = mujoco.mj_name2id(model, kind.value, name);
      if (result < 0) throw new Error(`MuJoCo 找不到 ${name}`);
      return result;
    };
    this.joints = joints.map((joint) => {
      const index = id(mujoco.mjtObj.mjOBJ_JOINT, joint.name);
      return { ...joint, qpos: model.jnt_qposadr[index], dof: model.jnt_dofadr[index] };
    });
    this.visuals = visuals.map((visual) => ({
      ...visual, id: id(mujoco.mjtObj.mjOBJ_BODY, visual.body),
    }));
    this.base = id(mujoco.mjtObj.mjOBJ_BODY, 'base_link');
    this.wrists = ['l_joint7_link', 'r_joint7_link'].map((name) => id(mujoco.mjtObj.mjOBJ_BODY, name));
    this.tips = ['l_gripper_tip', 'r_gripper_tip'].map((name) => id(mujoco.mjtObj.mjOBJ_SITE, name));
    this.targets = new Float64Array(joints.length);
    this.reference = new Float64Array(joints.length);
    this.velocityTargets = new Float64Array(joints.length);
    this.reset();
  }

  setTarget(index, value) {
    const joint = this.joints[index];
    if (!joint || !Number.isFinite(value)) throw new RangeError('无效的关节指令');
    this.targets[index] = Math.max(joint.lower, Math.min(joint.upper, value));
    this.velocityTargets[index] = NaN;
  }

  reset() {
    this.mujoco.mj_resetData(this.model, this.data);
    this.joints.forEach(({ qpos }, index) => {
      this.setTarget(index, this.data.qpos[qpos]);
      this.reference[index] = this.targets[index];
    });
    this.mujoco.mj_forward(this.model, this.data);
  }

  step(count = 1, updateControl) {
    const { mujoco, model, data, timestep } = this;
    for (let tick = 0; tick < count; tick += 1) {
      mujoco.mj_step1(model, data);
      updateControl?.();
      const position = data.qpos;
      const velocity = data.qvel;
      const bias = data.qfrc_bias;
      const applied = data.qfrc_applied;

      this.joints.forEach(({ qpos, dof, index, effort, lower, upper }, joint) => {
        let desiredVelocity = this.velocityTargets[joint];
        if (Number.isFinite(desiredVelocity)) {
          const increment = this.reference[joint] + desiredVelocity * timestep - position[qpos];
          const lead = Math.max(-MAX_REFERENCE_LEAD, Math.min(MAX_REFERENCE_LEAD, increment));
          this.reference[joint] = Math.max(lower, Math.min(upper, position[qpos] + lead));
        } else {
          const remaining = this.targets[joint] - this.reference[joint];
          const interval = JOINT_SPEED_LIMIT * timestep;
          this.reference[joint] += Math.max(-interval, Math.min(interval, remaining));
          desiredVelocity = 0;
        }

        const torque = bias[dof] + STIFFNESS[index] * (this.reference[joint] - position[qpos])
          + DAMPING[index] * (desiredVelocity - velocity[dof]);
        applied[dof] = Math.max(-effort, Math.min(effort, torque));
      });
      mujoco.mj_step2(model, data);
    }
    mujoco.mj_forward(model, data);
  }
}
