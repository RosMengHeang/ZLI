import { lazyPane } from "../ui/lazyPane.js";

export const BuddiesPane = lazyPane(() => import("../buddies/BuddiesPane.js").then((module) => module.BuddiesPane));
export const HandChatDialog = lazyPane(() =>
  import("../buddies/HandChatDialog.js").then((module) => module.HandChatDialog),
);
export const NewAgentDialog = lazyPane(() =>
  import("../sessions/NewAgentDialog.js").then((module) => module.NewAgentDialog),
);
export const PluginActionDialog = lazyPane(() =>
  import("../plugins/PluginActionDialog.js").then((module) => module.PluginActionDialog),
);
export const FilesPane = lazyPane(() => import("../files/FilesPane.js").then((module) => module.FilesPane));
export const HandoffDialog = lazyPane(() =>
  import("../sessions/HandoffDialog.js").then((module) => module.HandoffDialog),
);
export const IssuesDialog = lazyPane(() => import("../issues/IssuesDialog.js").then((module) => module.IssuesDialog));
export const ReviewPane = lazyPane(() => import("../review/ReviewPane.js").then((module) => module.ReviewPane));
export const WhatsNewDialog = lazyPane(() =>
  import("../updates/WhatsNewDialog.js").then((module) => module.WhatsNewDialog),
);
export const MoveDialog = lazyPane(() => import("../machines/move/MoveDialog.js").then((module) => module.MoveDialog));
export const BrowserPane = lazyPane(() => import("../browser/BrowserPane.js").then((module) => module.BrowserPane));
export const MachineAppPane = lazyPane(() =>
  import("../browser/MachineAppPane.js").then((module) => module.MachineAppPane),
);
export const SandboxSetupHost = lazyPane(() =>
  import("../machines/setup/SandboxSetupDialog.js").then((module) => module.SandboxSetupHost),
);
export const MobilePane = lazyPane(() => import("../mobile/MobilePane.js").then((module) => module.MobilePane));
export const PullRequestPane = lazyPane(() =>
  import("../review/PullRequestPane.js").then((module) => module.PullRequestPane),
);
export const PullRequestsPage = lazyPane(() =>
  import("../review/PullRequestsPage.js").then((module) => module.PullRequestsPage),
);
export const SettingsDialog = lazyPane(() =>
  import("../settings/SettingsDialog.js").then((module) => module.SettingsDialog),
);
export const CompareRunsDialog = lazyPane(() =>
  import("../sessions/CompareRunsDialog.js").then((module) => module.CompareRunsDialog),
);
export const ThemeEditor = lazyPane(() => import("../theme/ThemeEditor.js").then((module) => module.ThemeEditor));
export const WelcomeDialog = lazyPane(() =>
  import("../welcome/WelcomeDialog.js").then((module) => module.WelcomeDialog),
);
export const CloneDialog = lazyPane(() => import("../forges/CloneDialog.js").then((module) => module.CloneDialog));
export const PromptsDialog = lazyPane(() =>
  import("../prompts/PromptsDialog.js").then((module) => module.PromptsDialog),
);
export const LegacyImportDialog = lazyPane(() =>
  import("../settings/LegacyImportDialog.js").then((module) => module.LegacyImportDialog),
);
export const WorktreeDialog = lazyPane(() => import("./WorktreeDialog.js").then((module) => module.WorktreeDialog));
export const AgentReachDialog = lazyPane(() =>
  import("../setup/AgentReachDialog.js").then((module) => module.AgentReachDialog),
);
export const AgentTrustDialog = lazyPane(() =>
  import("../setup/AgentTrustDialog.js").then((module) => module.AgentTrustDialog),
);
export const SetupApprovalDialog = lazyPane(() =>
  import("../setup/SetupApprovalDialog.js").then((module) => module.SetupApprovalDialog),
);
export const CloseAgentDialog = lazyPane(() => import("./AgentDialogs.js").then((module) => module.CloseAgentDialog));
export const DeleteAgentDialog = lazyPane(() => import("./AgentDialogs.js").then((module) => module.DeleteAgentDialog));
export const KeepRunDialog = lazyPane(() => import("./AgentDialogs.js").then((module) => module.KeepRunDialog));
export const RenameAgentDialog = lazyPane(() => import("./AgentDialogs.js").then((module) => module.RenameAgentDialog));
