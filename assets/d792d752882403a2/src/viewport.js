import * as THREE from 'three';
import { OrbitControls } from '../vendor/three/OrbitControls.js';
import { STLLoader } from '../vendor/three/STLLoader.js';
import { FLOOR_HEIGHT } from './simulation.js';
import { createTcpControls } from './tcp-controls.js';

const SCENE_BACKGROUND = 0x09090d;

export function createViewport(container, simulation, compactScene, tcpEvents) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(SCENE_BACKGROUND);
  scene.fog = new THREE.Fog(SCENE_BACKGROUND, 2.5, 6.0);

  const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 12);
  camera.up.set(0, 0, 1);
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.domElement.setAttribute('aria-label', 'T701-HT 双臂三维视图 / Dual-arm 3D view');
  container.prepend(renderer.domElement);

  const tcp = createTcpControls(scene, camera, renderer.domElement, {
    ...tcpEvents, onDragging: (value) => { controls.enabled = !value; },
  });
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.minDistance = 0.35;
  controls.maxDistance = 3.5;
  controls.maxPolarAngle = Math.PI * 0.49;

  const layout = container.parentElement;
  const tools = layout.querySelector('.scene-tools');
  const transport = layout.querySelector('.transport-card');
  const panel = layout.querySelector('#cartesian-panel');
  const heading = panel.querySelector('summary');
  const homeDirection = new THREE.Vector3(1, -0.63, 0.46).normalize();
  let fitDistance = 0;

  function resetView() {
    controls.target.set(0.035, 0, 0.28);
    camera.position.copy(homeDirection).multiplyScalar(fitDistance).add(controls.target);
    controls.update();
  }

  function resize() {
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (!width || !height) return;
    const bounds = container.getBoundingClientRect();
    const top = Math.min(height * 0.38, tools.getBoundingClientRect().bottom - bounds.top + 12);
    const bottomCard = transport.getBoundingClientRect().top - bounds.top - 12;
    const bottom = Math.max(top + height * 0.32, compactScene.matches
      ? bottomCard - heading.offsetHeight - 6
      : bottomCard);
    const right = !compactScene.matches && panel.open
      ? panel.getBoundingClientRect().left - bounds.left - 14
      : width - 10;
    const left = 10;
    const span = Math.min(bottom - top, (right - left) / 0.77);
    const nextDistance = THREE.MathUtils.clamp(1.15 * height / span, 1.18, 3.15);
    camera.setViewOffset(width, height, (width - right - left) / 2, (height - bottom - top) / 2, width, height);
    if (fitDistance) {
      const offset = camera.position.sub(controls.target);
      const distance = THREE.MathUtils.clamp(offset.length() * nextDistance / fitDistance, controls.minDistance, controls.maxDistance);
      offset.setLength(distance).add(controls.target);
    }
    fitDistance = nextDistance;
    renderer.setSize(width, height, false);
    renderer.render(scene, camera);
  }

  const sky = new THREE.HemisphereLight(0xf4f9ff, 0x929fab, 2.2);
  const key = new THREE.DirectionalLight(0xffffff, 2.75);
  key.position.set(0.8, -0.85, 1.75);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  Object.assign(key.shadow.camera, { left: -0.78, right: 0.78, top: 0.78, bottom: -0.78, near: 0.2, far: 4 });
  key.shadow.normalBias = 0.002;
  const fill = new THREE.DirectionalLight(0xc5ddff, 1.25);
  fill.position.set(-0.7, 0.5, 0.9);
  scene.add(sky, key, fill);

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(20, 20),
    new THREE.MeshStandardMaterial({ color: 0x101114, roughness: 0.95 }),
  );
  floor.position.z = FLOOR_HEIGHT;
  floor.receiveShadow = true;
  const grid = new THREE.GridHelper(20, 200, 0x3aab69, 0x235039);
  grid.rotation.x = Math.PI / 2;
  grid.position.z = FLOOR_HEIGHT + 0.0005;
  grid.material.transparent = true;
  grid.material.opacity = 0.72;
  scene.add(floor, grid);

  const loader = new STLLoader();
  const geometry = new Map();
  const bodies = new Map();
  // Paired links share one material, using the left arm's palette as reference.
  const materials = new Map();
  const referenceVisuals = new Map(simulation.visuals
    .filter((visual) => !visual.body.startsWith('r_'))
    .map((visual) => [visual.body.replace(/^l_/, ''), visual]));
  for (const visual of simulation.visuals) {
    if (!geometry.has(visual.mesh)) {
      geometry.set(visual.mesh, loader.parse(simulation.meshes.get(visual.mesh)));
    }
    if (!bodies.has(visual.id)) {
      const body = new THREE.Group();
      bodies.set(visual.id, body);
      scene.add(body);
    }

    const materialKey = visual.body.replace(/^[lr]_/, '');
    if (!materials.has(materialKey)) {
      const reference = referenceVisuals.get(materialKey) ?? visual;
      materials.set(materialKey, new THREE.MeshStandardMaterial({
        color: new THREE.Color().setRGB(...reference.rgba.slice(0, 3), THREE.SRGBColorSpace),
        roughness: 0.48,
        metalness: 0.24,
      }));
    }
    const material = materials.get(materialKey);
    const object = new THREE.Mesh(geometry.get(visual.mesh), material);
    object.position.set(...visual.xyz);
    object.rotation.set(...visual.rpy, 'ZYX');
    object.scale.set(...visual.scale);
    object.castShadow = true;
    object.receiveShadow = true;
    bodies.get(visual.id).add(object);
  }

  function render(poseChanged = true) {
    const cameraChanged = controls.enabled && controls.update();
    const gizmoChanged = tcp.takeDirty();
    if (!poseChanged && !cameraChanged && !gizmoChanged) return;
    if (poseChanged) {
      const pos = simulation.data.xpos;
      const rot = simulation.data.xquat;
      for (const [id, body] of bodies) {
        body.position.fromArray(pos, id * 3);
        const offset = id * 4;
        body.quaternion.set(rot[offset + 1], rot[offset + 2], rot[offset + 3], rot[offset]);
      }
    }
    if (poseChanged || gizmoChanged) tcp.updateActual(simulation);
    renderer.render(scene, camera);
  }

  resize();
  resetView();
  render();
  const observer = new ResizeObserver(resize);
  [container, tools, transport, heading].forEach((element) => observer.observe(element));
  panel.addEventListener('toggle', resize);
  return { render, resetView, tcp };
}
