import { lazy } from "react";

export const BuddiesPane = lazy(() =>
  import("../buddies/BuddiesPane.js").then((module) => ({ default: module.BuddiesPane })),
);
export const HandChatDialog = lazy(() =>
  import("../buddies/HandChatDialog.js").then((module) => ({ default: module.HandChatDialog })),
);
export const NewAgentDialog = lazy(() =>
  import("../sessions/NewAgentDialog.js").then((module) => ({ default: module.NewAgentDialog })),
);
export const PluginActionDialog = lazy(() =>
  import("../plugins/PluginActionDialog.js").then((module) => ({ default: module.PluginActionDialog })),
);
export const FilesPane = lazy(() => import("../files/FilesPane.js").then((module) => ({ default: module.FilesPane })));
export const HandoffDialog = lazy(() =>
  import("../sessions/HandoffDialog.js").then((module) => ({ default: module.HandoffDialog })),
);
export const MoveDialog = lazy(() =>
  import("../machines/move/MoveDialog.js").then((module) => ({ default: module.MoveDialog })),
);
export const IssuesDialog = lazy(() =>
  import("../issues/IssuesDialog.js").then((module) => ({ default: module.IssuesDialog })),
);
export const ReviewPane = lazy(() =>
  import("../review/ReviewPane.js").then((module) => ({ default: module.ReviewPane })),
);
export const WhatsNewDialog = lazy(() =>
  import("../updates/WhatsNewDialog.js").then((module) => ({ default: module.WhatsNewDialog })),
);
export const BrowserPane = lazy(() =>
  import("../browser/BrowserPane.js").then((module) => ({ default: module.BrowserPane })),
);
export const MobilePane = lazy(() =>
  import("../mobile/MobilePane.js").then((module) => ({ default: module.MobilePane })),
);
export const PullRequestPane = lazy(() =>
  import("../review/PullRequestPane.js").then((module) => ({ default: module.PullRequestPane })),
);
export const PullRequestsPage = lazy(() =>
  import("../review/PullRequestsPage.js").then((module) => ({ default: module.PullRequestsPage })),
);
export const SettingsDialog = lazy(() =>
  import("../settings/SettingsDialog.js").then((module) => ({ default: module.SettingsDialog })),
);
export const CompareRunsDialog = lazy(() =>
  import("../sessions/CompareRunsDialog.js").then((module) => ({ default: module.CompareRunsDialog })),
);
export const ThemeEditor = lazy(() =>
  import("../theme/ThemeEditor.js").then((module) => ({ default: module.ThemeEditor })),
);
export const WelcomeDialog = lazy(() =>
  import("../welcome/WelcomeDialog.js").then((module) => ({ default: module.WelcomeDialog })),
);
export const CloneDialog = lazy(() =>
  import("../forges/CloneDialog.js").then((module) => ({ default: module.CloneDialog })),
);
export const PromptsDialog = lazy(() =>
  import("../prompts/PromptsDialog.js").then((module) => ({ default: module.PromptsDialog })),
);
export const LegacyImportDialog = lazy(() =>
  import("../settings/LegacyImportDialog.js").then((module) => ({ default: module.LegacyImportDialog })),
);
export const WorktreeDialog = lazy(() =>
  import("./WorktreeDialog.js").then((module) => ({ default: module.WorktreeDialog })),
);
export const AgentReachDialog = lazy(() =>
  import("../setup/AgentReachDialog.js").then((module) => ({ default: module.AgentReachDialog })),
);
export const AgentTrustDialog = lazy(() =>
  import("../setup/AgentTrustDialog.js").then((module) => ({ default: module.AgentTrustDialog })),
);
export const SetupApprovalDialog = lazy(() =>
  import("../setup/SetupApprovalDialog.js").then((module) => ({ default: module.SetupApprovalDialog })),
);
export const CloseAgentDialog = lazy(() =>
  import("./AgentDialogs.js").then((module) => ({ default: module.CloseAgentDialog })),
);
export const DeleteAgentDialog = lazy(() =>
  import("./AgentDialogs.js").then((module) => ({ default: module.DeleteAgentDialog })),
);
export const KeepRunDialog = lazy(() =>
  import("./AgentDialogs.js").then((module) => ({ default: module.KeepRunDialog })),
);
export const RenameAgentDialog = lazy(() =>
  import("./AgentDialogs.js").then((module) => ({ default: module.RenameAgentDialog })),
);
