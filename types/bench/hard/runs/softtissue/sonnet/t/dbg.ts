import { initDevice } from "../../../../../../../render/device.ts";
const g = await initDevice();
console.log(g.device.limits.maxComputeWorkgroupsPerDimension, g.device.limits.maxStorageBufferBindingSize, g.device.limits.maxBufferSize, g.device.limits.maxStorageBuffersPerShaderStage);
