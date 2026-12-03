import * as THREE from 'three';
import { TransformControls } from '../vendor/three/TransformControls.js';

const BALL_RADIUS = 0.021;
const TARGET_GREEN = 0x54d68b;

export function createTcpControls(scene, camera, canvas, { onTarget, onSelect, onDragging }) {
  const base = new THREE.Group();
  scene.add(base);
  const targets = Array.from({ length: 2 }, () => {
    const target = new THREE.Group();
    const strokeStyle = { color: TARGET_GREEN, depthTest: false, toneMapped: false };
    const ball = new THREE.Mesh(
      new THREE.SphereGeometry(BALL_RADIUS, 16, 12),
      new THREE.MeshBasicMaterial({ ...strokeStyle, transparent: true, opacity: 0.42, depthWrite: false }),
    );
    ball.renderOrder = 5;
    const outline = new THREE.LineBasicMaterial(strokeStyle);
    const ring = new THREE.BufferGeometry().setFromPoints(Array.from({ length: 48 }, (_, i) => {
      const angle = i * Math.PI * 2 / 48;
      return new THREE.Vector3(BALL_RADIUS * Math.cos(angle), BALL_RADIUS * Math.sin(angle), 0);
    }));
    for (const [x, y] of [[0, 0], [Math.PI / 2, 0], [0, Math.PI / 2]]) {
      const circle = new THREE.LineLoop(ring, outline);
      circle.rotation.set(x, y, 0);
      circle.renderOrder = 6;
      target.add(circle);
    }
    target.add(ball);

    const actual = new THREE.Mesh(
      new THREE.SphereGeometry(0.006, 12, 8),
      new THREE.MeshBasicMaterial(strokeStyle),
    );
    actual.renderOrder = 6;
    const line = new THREE.Line(
      new THREE.BufferGeometry()
        .setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3))
        .setAttribute('lineDistance', new THREE.BufferAttribute(new Float32Array(2), 1)),
      new THREE.LineDashedMaterial({ ...strokeStyle, dashSize: 0.008, gapSize: 0.005 }),
    );
    line.renderOrder = 5;
    line.frustumCulled = false;
    base.add(target, actual, line);
    return { target, ball, actual, line };
  });

  let active = 0;
  let dirty = true;
  const gizmo = new TransformControls(camera, canvas);
  gizmo.setSize(0.58);
  const helper = gizmo.getHelper();
  scene.add(helper);

  function select(arm) {
    if (gizmo.dragging) return;
    active = arm;
    gizmo.attach(targets[arm].target);
    gizmo.axis = null;
    helper.updateMatrixWorld(true);
    onSelect(arm);
    dirty = true;
  }

  gizmo.attach(targets[active].target);
  gizmo.addEventListener('change', () => { dirty = true; });
  gizmo.addEventListener('dragging-changed', ({ value }) => onDragging(value));
  gizmo.addEventListener('objectChange', () => {
    const { target } = targets[active];
    onTarget(active, { position: target.position.clone(), orientation: target.quaternion.clone() }, gizmo.mode);
  });

  const pointer = new THREE.Vector2();
  const raycaster = new THREE.Raycaster();
  const pickable = targets.map(({ ball }) => ball);
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || gizmo.dragging) return;
    const rect = canvas.getBoundingClientRect();
    pointer.set((event.clientX - rect.left) / rect.width * 2 - 1, 1 - (event.clientY - rect.top) / rect.height * 2);
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObjects(pickable, false)[0];
    if (hit) select(pickable.indexOf(hit.object));
  }, true);
  canvas.addEventListener('pointercancel', () => gizmo.pointerUp(null));

  const inverse = new THREE.Quaternion();
  return {
    select,
    setMode(mode) {
      if (gizmo.dragging) return false;
      gizmo.setMode(mode);
      gizmo.axis = null;
      dirty = true;
      return true;
    },
    setPose(arm, pose) {
      if (gizmo.dragging && arm === active) return;
      targets[arm].target.position.copy(pose.position);
      targets[arm].target.quaternion.copy(pose.orientation);
      dirty = true;
    },
    takeDirty() {
      const changed = dirty;
      dirty = false;
      return changed;
    },
    updateActual(simulation) {
      const { data, tips } = simulation;
      const offset = simulation.base * 4;
      const q = data.xquat;
      base.position.fromArray(data.xpos, simulation.base * 3);
      base.quaternion.set(q[offset + 1], q[offset + 2], q[offset + 3], q[offset]);
      inverse.copy(base.quaternion).invert();

      const positions = data.site_xpos;
      targets.forEach(({ target, actual, line }, arm) => {
        actual.position.fromArray(positions, tips[arm] * 3).sub(base.position).applyQuaternion(inverse);
        const distance = actual.position.distanceTo(target.position);
        const separated = distance > 0.006;
        actual.visible = separated;
        line.visible = separated;
        if (!separated) return;
        const points = line.geometry.attributes.position;
        points.setXYZ(0, actual.position.x, actual.position.y, actual.position.z);
        points.setXYZ(1, target.position.x, target.position.y, target.position.z);
        points.needsUpdate = true;
        const distances = line.geometry.attributes.lineDistance;
        distances.setX(1, distance);
        distances.needsUpdate = true;
      });
    },
  };
}
