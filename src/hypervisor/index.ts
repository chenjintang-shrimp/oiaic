export {
  HypervisorRegistry,
  type CloneMode,
  type DiscoverTemplatesOptions,
  type HypervisorDriver,
  type HypervisorKind,
  type ProvisionedSeatVm,
  type ProvisionSeatRequest,
  type SeatTransportConfig,
  type TemplateSharedFolder,
  type TemplateVmInfo,
} from "./types.js";
export { createVmwareDriver, type VmwareDriverOptions } from "./vmware.js";
export {
  createDefaultPowerShellExecutor,
  createHypervDriver,
  type HypervDriverOptions,
  type PowerShellExecutor,
} from "./hyperv.js";
export {
  HypervWmiClient,
  mapPointerCoords,
  rgb565ToPng,
  type HypervCoordMode,
  type HypervSidecarTransport,
  type HypervWmiClientOptions,
  type SidecarCommand,
  type SidecarReply,
} from "./hyperv-wmi-client.js";
export { keysymToPs2Scancodes } from "./scancodes.js";

import { HypervisorRegistry } from "./types.js";
import { createVmwareDriver, type VmwareDriverOptions } from "./vmware.js";
import { createHypervDriver, type HypervDriverOptions } from "./hyperv.js";

/** Create a registry pre-populated with all built-in hypervisor drivers (VMware + Hyper-V). */
export function createDefaultHypervisorRegistry(
  vmwareOptions?: VmwareDriverOptions,
  hypervOptions?: HypervDriverOptions,
): HypervisorRegistry {
  return new HypervisorRegistry()
    .register(createVmwareDriver(vmwareOptions), { asDefault: true })
    .register(createHypervDriver(hypervOptions));
}
