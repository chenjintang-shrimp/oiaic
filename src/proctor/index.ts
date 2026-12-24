export {
  ContestProctor,
  TINADEC_HARNESS_CLIENT_NAME,
  type ContestFormat,
  type ProctorConfig,
  type ProctorEvent,
  type ProctorObserver,
  type ProctorPhase,
  type ProctorStatus,
  type SeatConfig,
  type SeatStatus,
  type SeatVmBinding,
  type SubmissionFileRecord,
  type SubmissionSnapshot,
  type TranscriptEntry,
  type TranscriptEntryKind,
} from "./proctor.js";
export {
  ContestReference,
  DEFAULT_REFERENCE_MAX_BYTES,
  type ReferenceFreezeSnapshot,
  type ReferenceSearchMatch,
} from "../contest/reference.js";
export {
  HidLeaseManager,
  type HidLeaseAcquireResult,
  type HidLeaseContentionEvent,
  type HidLeaseGuard,
  type HidLeaseHolder,
  type HidLeaseManagerOptions,
} from "../contest/hid-lease.js";
export {
  TeamIrcHub,
  extractIrcMentions,
  type TeamIrcHubOptions,
  type TeamIrcListener,
  type TeamIrcMessage,
  type TeamIrcMessageKind,
} from "../contest/team-irc.js";
export {
  formatTeamAaDeveloperMessage,
  type AgentBenchmarkProfile,
  type TeamMemberProfile,
} from "../contest/icpc-profile.js";
export {
  createDefaultHypervisorRegistry,
  createDefaultPowerShellExecutor,
  createHypervDriver,
  createVmwareDriver,
  HypervisorRegistry,
  HypervWmiClient,
  keysymToPs2Scancodes,
  mapPointerCoords,
  rgb565ToPng,
  type CloneMode,
  type DiscoverTemplatesOptions,
  type HypervCoordMode,
  type HypervDriverOptions,
  type HypervisorDriver,
  type HypervisorKind,
  type HypervSidecarTransport,
  type HypervWmiClientOptions,
  type PowerShellExecutor,
  type ProvisionedSeatVm,
  type ProvisionSeatRequest,
  type SeatTransportConfig,
  type SidecarCommand,
  type SidecarReply,
  type TemplateSharedFolder,
  type TemplateVmInfo,
  type VmwareDriverOptions,
} from "../hypervisor/index.js";
export { VmxDocument, type VmxDiskInfo, type VmxSharedFolder, type VmxSummary } from "../vmx.js";
export {
  allocateVncPort,
  cloneAndProvisionSeat,
  DEFAULT_VM_SEARCH_DIRS,
  destroyProvisionedSeat,
  discoverMotherVms,
  listVmSnapshots,
  resolveVmrunBinary,
  type MotherVmInfo,
  type ProvisionedSeat,
  type ProvisionSeatOptions,
  type VmrunExecutor,
} from "../vm-provision.js";
export {
  startProctorServer,
  type ProctorServer,
  type ProctorServerOptions,
} from "./server.js";
export {
  handleMcpSeatRequest,
  MCP_PROTOCOL_VERSION,
} from "./mcp.js";
export {
  buildMagpieDriver,
  DEFAULT_MAGPIE_ORIGIN,
  inferMagpieWireApi,
  lookupCatalogModel,
  magpieEndpointBaseUrl,
  parseMagpieModelEntry,
  probeMagpie,
  resolveMagpieDriver,
  resolveMagpieOrigin,
  type MagpieDriverOptions,
  type MagpieHealth,
  type MagpieModelMeta,
  type MagpieWireApi,
} from "./magpie.js";
export {
  createDefaultContestConfig,
  loadContestConfig,
  parseContestConfig,
  type ContestFileConfig,
  type ContestSeatFileConfig,
  type LoadedContestConfig,
} from "./config.js";
export type {
  MasterCommand,
  SeatLifecycleState,
  SeatMetrics,
  WorkerDriverConfig,
  WorkerInitConfig,
  WorkerMessage,
} from "./protocol.js";
