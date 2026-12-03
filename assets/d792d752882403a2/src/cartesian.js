import { Euler, Quaternion, Vector3 } from 'three';
import { JOINTS_PER_ARM, JOINT_SPEED_LIMIT } from './simulation.js';

const ANGULAR_WEIGHT = 0.2;
const DAMPING = 0.028;
const POSITION_GAIN = 4;
const ANGULAR_GAIN = 4;
const MAX_LINEAR_SPEED = 0.20;
const MAX_ANGULAR_SPEED = 1.2;

// Solve (J Jᵀ + λ² I) y = e with Cholesky, then return Jᵀ y.
function dampedStep(jacobian, error, free) {
  const size = error.length;
  const factor = Array.from({ length: size }, () => new Float64Array(size));
  for (let i = 0; i < size; i += 1) {
    for (let j = 0; j <= i; j += 1) {
      let value = i === j ? DAMPING ** 2 : 0;
      for (const axis of free) value += jacobian[i][axis] * jacobian[j][axis];
      for (let k = 0; k < j; k += 1) value -= factor[i][k] * factor[j][k];
      factor[i][j] = i === j ? Math.sqrt(value) : value / factor[j][j];
    }
  }

  const projected = Float64Array.from(error);
  for (let i = 0; i < size; i += 1) {
    for (let j = 0; j < i; j += 1) projected[i] -= factor[i][j] * projected[j];
    projected[i] /= factor[i][i];
  }
  for (let i = size - 1; i >= 0; i -= 1) {
    for (let j = i + 1; j < size; j += 1) projected[i] -= factor[j][i] * projected[j];
    projected[i] /= factor[i][i];
  }

  const step = new Float64Array(JOINTS_PER_ARM);
  for (const axis of free) {
    for (let i = 0; i < size; i += 1) step[axis] += jacobian[i][axis] * projected[i];
  }
  return step;
}

function bodyPose(data, id) {
  const rotation = data.xquat;
  const offset = id * 4;
  return {
    position: new Vector3().fromArray(data.xpos, id * 3),
    orientation: new Quaternion(rotation[offset + 1], rotation[offset + 2], rotation[offset + 3], rotation[offset]),
  };
}

export function poseFields(pose) {
  const { x, y, z } = new Euler().setFromQuaternion(pose.orientation, 'ZYX');
  return [...pose.position.toArray(), ...[x, y, z].map((angle) => angle * 180 / Math.PI)];
}

export function poseTarget(values, useOrientation) {
  const angles = values.slice(3).map((value) => (value % 360) * Math.PI / 180);
  return {
    position: new Vector3(...values.slice(0, 3)),
    orientation: useOrientation ? new Quaternion().setFromEuler(new Euler(...angles, 'ZYX')) : null,
  };
}

export class CartesianControl {
  constructor(simulation) {
    this.simulation = simulation;
    const { mujoco, model } = simulation;
    this.linear = new mujoco.DoubleBuffer(3 * model.nv);
    this.angular = new mujoco.DoubleBuffer(3 * model.nv);
    this.arms = [0, JOINTS_PER_ARM].map((start) => simulation.joints.slice(start, start + JOINTS_PER_ARM));
  }

  pose(arm) {
    const { data, base, wrists, tips } = this.simulation;
    const basePose = bodyPose(data, base);
    const inverse = basePose.orientation.invert();
    const wrist = bodyPose(data, wrists[arm]);
    wrist.position.fromArray(data.site_xpos, tips[arm] * 3).sub(basePose.position).applyQuaternion(inverse);
    wrist.orientation.premultiply(inverse);
    return wrist;
  }

  hold(arm) {
    const { data, reference } = this.simulation;
    const start = arm * JOINTS_PER_ARM;
    this.arms[arm].forEach(({ qpos }, index) => {
      this.simulation.setTarget(start + index, data.qpos[qpos]);
      reference[start + index] = this.simulation.targets[start + index];
    });
  }

  track(arm, target) {
    const { mujoco, model, data, base, wrists, tips, velocityTargets } = this.simulation;
    const axes = this.arms[arm];
    const basePose = bodyPose(data, base);
    const tipPosition = new Vector3().fromArray(data.site_xpos, tips[arm] * 3);
    const delta = target.position.clone().applyQuaternion(basePose.orientation).add(basePose.position).sub(tipPosition);
    const twist = delta.multiplyScalar(Math.min(POSITION_GAIN, MAX_LINEAR_SPEED / delta.length())).toArray();
    if (target.orientation) {
      const wrist = bodyPose(data, wrists[arm]);
      const rotation = basePose.orientation.multiply(target.orientation).multiply(wrist.orientation.invert());
      const sine = Math.hypot(rotation.x, rotation.y, rotation.z);
      const angle = 2 * Math.atan2(sine, Math.abs(rotation.w));
      const speed = Math.min(ANGULAR_GAIN * angle, MAX_ANGULAR_SPEED);
      const scale = (rotation.w < 0 ? -1 : 1) * ANGULAR_WEIGHT * (sine > 1e-9 ? speed / sine : 2 * ANGULAR_GAIN);
      twist.push(scale * rotation.x, scale * rotation.y, scale * rotation.z);
    }

    mujoco.mj_jacSite(model, data, this.linear, this.angular, tips[arm]);
    const linear = this.linear.GetView();
    const angular = this.angular.GetView();
    const jacobian = twist.map((_, row) => axes.map(({ dof }) => row < 3
      ? linear[row * model.nv + dof]
      : ANGULAR_WEIGHT * angular[(row - 3) * model.nv + dof]));

    const angles = data.qpos;
    let allowed = axes.map((_, index) => index);
    let speeds;
    // Re-solve with a locked column when a bound joint would move farther out.
    for (;;) {
      speeds = dampedStep(jacobian, twist, allowed);
      const free = allowed.filter((i) => !(
        (angles[axes[i].qpos] <= axes[i].lower + 1e-4 && speeds[i] < 0)
        || (angles[axes[i].qpos] >= axes[i].upper - 1e-4 && speeds[i] > 0)
      ));
      if (free.length === allowed.length) break;
      allowed = free;
    }

    const scale = Math.min(1, JOINT_SPEED_LIMIT / Math.max(...speeds.map(Math.abs)));
    velocityTargets.set(speeds.map((speed) => speed * scale), arm * JOINTS_PER_ARM);
  }
}
