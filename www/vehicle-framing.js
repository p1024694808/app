import { Box3, MathUtils, Matrix4, Vector3 } from 'three';

// Keep the body clear of the canvas edge and the soft vignette around it.
const HORIZONTAL_LIMIT = 0.86;
const VERTICAL_LIMIT = 0.88;

export function createVehicleFraming(root) {
  const bounds = new Box3();
  const meshBounds = new Box3();
  const rootInverse = new Matrix4();
  const transform = new Matrix4();
  const cameraPoint = new Vector3();
  const corners = [];

  function capture(meshes) {
    root.updateWorldMatrix(true, true);
    rootInverse.copy(root.matrixWorld).invert();
    bounds.makeEmpty();
    corners.length = 0;
    for (const mesh of meshes) {
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      const box = mesh.geometry.boundingBox;
      if (!box || box.isEmpty()) continue;
      transform.multiplyMatrices(rootInverse, mesh.matrixWorld);
      bounds.union(meshBounds.copy(box).applyMatrix4(transform));
    }
    if (bounds.isEmpty()) return;
    for (const x of [bounds.min.x, bounds.max.x]) {
      for (const y of [bounds.min.y, bounds.max.y]) {
        for (const z of [bounds.min.z, bounds.max.z]) corners.push(new Vector3(x, y, z));
      }
    }
  }

  function fitFov(camera, preferredFov, depthOffset) {
    if (corners.length === 0 || camera.aspect <= 0) return preferredFov;
    root.updateWorldMatrix(true, false);
    camera.updateMatrixWorld();
    transform.multiplyMatrices(camera.matrixWorldInverse, root.matrixWorld);
    let halfFovTangent = Math.tan(MathUtils.degToRad(preferredFov / 2));
    for (const corner of corners) {
      cameraPoint.copy(corner).applyMatrix4(transform);
      const depth = -cameraPoint.z + depthOffset;
      if (depth <= camera.near) continue;
      halfFovTangent = Math.max(
        halfFovTangent,
        Math.abs(cameraPoint.x) / (depth * camera.aspect * HORIZONTAL_LIMIT),
        Math.abs(cameraPoint.y) / (depth * VERTICAL_LIMIT),
      );
    }
    return MathUtils.radToDeg(2 * Math.atan(halfFovTangent));
  }

  return { capture, fitFov };
}
