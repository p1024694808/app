import * as THREE from 'three';

export function renderWidgetVehicle(renderer, source, environment, privateMeshes, privateMaterials) {
  const width = 720;
  const height = 390;
  const car = source.clone(true);
  const original = [];
  source.traverse(object => original.push(object));
  let index = 0;
  car.traverse(object => {
    const sourceObject = original[index++];
    const materials = Array.isArray(sourceObject.material) ? sourceObject.material : [sourceObject.material];
    if (privateMeshes.includes(sourceObject) || materials.some(material => privateMaterials.includes(material))) {
      object.visible = false;
    }
  });
  car.position.set(0, 0, 0);
  car.rotation.set(0, 0, 0);
  car.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(car);
  if (bounds.isEmpty()) return '';
  const center = bounds.getCenter(new THREE.Vector3());
  const size = bounds.getSize(new THREE.Vector3());
  const scene = new THREE.Scene();
  scene.environment = environment;
  scene.add(car, new THREE.HemisphereLight(0xdceaff, 0x283249, 1.4));
  const key = new THREE.DirectionalLight(0xe5efff, 3);
  key.position.set(-3, 5, -4);
  scene.add(key);
  const side = new THREE.DirectionalLight(0xb5d9ff, 1.5);
  side.position.set(3, 4, 5);
  scene.add(side);

  const view = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 100);
  view.position.copy(center).addScaledVector(new THREE.Vector3(-1.32, 0.27, -1.05), Math.max(size.x, size.z));
  view.lookAt(center);
  view.updateMatrixWorld(true);
  const projected = new THREE.Box3();
  for (const x of [bounds.min.x, bounds.max.x]) {
    for (const y of [bounds.min.y, bounds.max.y]) {
      for (const z of [bounds.min.z, bounds.max.z]) {
        projected.expandByPoint(new THREE.Vector3(x, y, z).applyMatrix4(view.matrixWorldInverse));
      }
    }
  }
  const frame = projected.getSize(new THREE.Vector3());
  const aspect = width / height;
  const halfHeight = Math.max(frame.y, frame.x / aspect) * 0.55;
  view.left = -halfHeight * aspect;
  view.right = halfHeight * aspect;
  view.top = halfHeight;
  view.bottom = -halfHeight;
  view.updateProjectionMatrix();

  const target = new THREE.WebGLRenderTarget(width, height, { colorSpace: THREE.SRGBColorSpace });
  target.samples = 4;
  const previousTarget = renderer.getRenderTarget();
  const previousClear = renderer.getClearColor(new THREE.Color()).clone();
  const previousAlpha = renderer.getClearAlpha();
  const pixels = new Uint8Array(width * height * 4);
  try {
    renderer.setRenderTarget(target);
    renderer.setClearColor(0, 0);
    renderer.clear();
    renderer.render(scene, view);
    renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
  } finally {
    renderer.setRenderTarget(previousTarget);
    renderer.setClearColor(previousClear, previousAlpha);
    target.dispose();
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  const bitmap = context.createImageData(width, height);
  const stride = width * 4;
  for (let y = 0; y < height; y++) {
    const sourceRow = (height - y - 1) * stride;
    bitmap.data.set(pixels.subarray(sourceRow, sourceRow + stride), y * stride);
  }
  context.putImageData(bitmap, 0, 0);
  // Fit the visible silhouette, keeping the native widget's 720 x 390 image contract.
  let left = width, right = -1, top = height, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (bitmap.data[(y * width + x) * 4 + 3] < 10) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  if (right < left || bottom < top) return null;
  const visibleWidth = right - left + 1;
  const visibleHeight = bottom - top + 1;
  const zoom = Math.min(1.65, width * 0.86 / visibleWidth, height * 0.72 / visibleHeight);
  const fitted = document.createElement('canvas');
  fitted.width = width;
  fitted.height = height;
  const output = fitted.getContext('2d');
  output.imageSmoothingQuality = 'high';
  output.drawImage(canvas, (width - (left + right + 1) * zoom) / 2,
    (height - (top + bottom + 1) * zoom) / 2, width * zoom, height * zoom);
  return fitted.toDataURL('image/png').split(',')[1];
}

