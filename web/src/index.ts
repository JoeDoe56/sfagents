/**
 * Public API of @sfagents/web: the web server behind `sfagents web`.
 */

export { WebServer, DEFAULT_HOST, DEFAULT_PORT, PUBLIC_DIR, parsePublicOrigin } from './server.js';
export { WebAuth, AuthError, newAccessToken, SESSION_COOKIE } from './auth.js';
export { ProvidersApi } from './providers-api.js';
export type { SignInStarters } from './providers-api.js';
export type { WebServerOptions } from './server.js';
export { Up2kStore, Up2kError, up2kChunkSize, chunkHash, DEFAULT_MAX_UPLOAD_BYTES } from './up2k.js';
export type { HandshakeRequest, HandshakeResponse } from './up2k.js';
export { SystemMonitor, nodeSystemSource, parseCpuinfo, NVIDIA_SMI_ARGS, parseMeminfo, parseDiskstats, parseNetDev, parseNetstatIb, parseVmStat, parseNvidiaSmi, parseIoregGpu, parseIoregDisk, parseMounts } from './system.js';
export type { SystemSnapshot, SystemSource, SystemMonitorOptions, DriveUsage, DiskCounters } from './system.js';
export { lhmReadings } from './lhm.js';
export type { LhmSensor, LhmReadings, LhmReader } from './lhm.js';
export { WindowsSensorClient, sensorEnvironment } from './windows-sensors.js';
export { LinuxSensorClient } from './linux-sensors.js';
export { acquirePrivileges, runElevatedWindows, winArg } from './privileges.js';
export type { Privileges, ElevatedStep } from './privileges.js';
export { describeCall, displayItems, displaySections } from './display.js';
export { switchNote, accessChanges } from './agent-switch.js';
export type { SwitchSide } from './agent-switch.js';
export type { DisplayItem, DisplayArtifact, DisplayApproval, DisplayAttachment, DisplaySection } from './display.js';
export { FileService, FileError, typeOf, explain } from './files.js';
export { pickNativeFolder, runFolderDialog } from './folder-dialog.js';
export type { FolderDialogRunner, FolderDialogResult } from './folder-dialog.js';
export type { FileEntry, FileInfo, FileKind, Job, Conflict, ConflictItem } from './files.js';
export { Trash, freeName } from './trash.js';
export { writeZip, zipSourcesFor, readZipEntries, extractZip, safeEntryPath, crc32, ZipError } from './zip.js';
export type { ZipSource, ZipEntry } from './zip.js';
export { PerformanceMonitor, parseNetDevByInterface, parseDiskstatsByDisk, parseMeminfoFields } from './performance.js';
export type { Detail, Point, DetailPoint } from './performance.js';
export { ProcessMonitor, ProcessError, parseProcStat, parsePs, parseEtime, parseWho, parseSystemctl, parseDesktopEntry, PRIORITY_LEVELS } from './processes.js';
export type { ProcessRow, ProcessDetail, ServiceRow, StartupRow } from './processes.js';
export { PowerShell } from './powershell.js';
export { AgentSettingsStore, EFFORT_LEVELS, ModelWindows, parseEffort } from './agent-settings.js';
export { ModelCatalog, MODEL_LIST_TTL_MS } from './model-catalog.js';
export type { CatalogModel, ModelPage, ModelListCache, ModelCatalogOptions } from './model-catalog.js';
export { Dictation, ASR_MODEL, TTS_MODEL, RUNTIME_RELEASE, DEFAULT_SPEECH_SETTINGS, wavSeconds, detectHardware, runtimeChoices, transcriptFromAnswer, deviceFromList, glossaryContext, speechText, trimReference, llamaLeftovers, SPEECH_RATE, physicalCores, coresFromCpuinfo, isNoRoom, nvidiaFreeMb, placementText } from './dictation.js';
export type { DictationStatus, VoiceStatus, RuntimeRelease, SpeechSettings, Hardware, Backend, Placement } from './dictation.js';
export { PushToTalk, Segmenter, joinPiece, hasSpeech, isFiller, KeyboardProcess, windowsHotkeyLine, namedHotkeyLine, KEYBOARD_WORKER, pcmToWav, readWav, windowsVirtualKey, modifierMask, WINDOWS_INPUT_EXE, SOUNDS_DIR } from './push-to-talk.js';
export type { PushToTalkStatus, Keyboard, KeyboardEvents, Microphone, Chimes, Piece } from './push-to-talk.js';
export { ScreenMirror, DISPLAY_SCALES, SCREEN_RESOLUTIONS, streamConfig, transportChain, classifyAddress, vdisplayTaskXml, SCREEN_VERSION, SCREEN_ASSETS } from './screen.js';
export type { ScreenStatus, ScreenInfo, DeviceScreenSettings } from './screen.js';
export { rewriteCsp } from './apps.js';
export { LogBook, defaultLogDir } from './logs.js';
export type { LogLine } from './logs.js';
export * from './gitrepo.js';
export * from './gitapi.js';
