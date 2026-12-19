import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { VERSION, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { formatHeaderMetadata, projectDisplayName, type UiPolishPrefs } from "../ui-polish.ts";

const execFileAsync = promisify(execFile);

export interface GitHeaderState {
  branch: string | null;
  dirty: boolean;
}

export async function readGitState(cwd: string): Promise<GitHeaderState> {
  try {
    const [{ stdout: branchOut }, { stdout: statusOut }] = await Promise.all([
      execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 1500 }),
      execFileAsync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd, timeout: 1500 }),
    ]);
    const branch = branchOut.trim();
    return {
      branch: branch && branch !== "HEAD" ? branch : null,
      dirty: statusOut.trim().length > 0,
    };
  } catch {
    return { branch: null, dirty: false };
  }
}

export function buildHeaderComponent(
  getCtx: () => ExtensionContext,
  theme: Theme,
  getPrefs: () => UiPolishPrefs,
  getGit: () => GitHeaderState,
  getCommands: () => string[],
): Component {
  return {
    invalidate() {},
    render(width: number): string[] {
      const currentCtx = getCtx();
      const projectName = projectDisplayName(currentCtx.cwd);
      const prefs = getPrefs();
      const git = getGit();
      const model =
        currentCtx.model && !(currentCtx.model.provider === "unknown" && currentCtx.model.id === "unknown")
          ? currentCtx.model.id
          : undefined;
      const meta = formatHeaderMetadata({
        version: VERSION,
        projectName,
        branch: git.branch,
        dirty: git.dirty,
        model,
        thinking: currentCtx.thinkingLevel ?? "off",
        zen: prefs.zen,
        commands: getCommands(),
      });

      const outerWidth = Math.max(24, width);

      // Zen mode: whisper-quiet single-line header
      if (prefs.zen) {
        const left = `${theme.fg("accent", theme.bold("pi"))} ${theme.fg("dim", "·")} ${theme.fg("text", projectName)}`;
        const rightParts: string[] = [];
        if (git.branch) rightParts.push(`${git.branch}${git.dirty ? "*" : ""}`);
        rightParts.push("zen");
        const right = theme.fg("dim", rightParts.join(" · "));
        const gap = Math.max(1, outerWidth - 2 - visibleWidth(left) - visibleWidth(right));
        const line =
          visibleWidth(left) + visibleWidth(right) + 1 <= outerWidth - 2
            ? ` ${left}${" ".repeat(gap)}${right}`
            : ` ${truncateToWidth(left, outerWidth - 2, "…")}`;
        return ["", line];
      }

      // Standard framed startup header
      const boxWidth = Math.min(outerWidth, 96);
      const innerWidth = Math.max(16, boxWidth - 2);
      const contentWidth = Math.max(10, innerWidth - 2);
      const border = (str: string) => theme.fg("border", str);

      // Top border with embedded title & branch badge
      const leftTitle = ` ${theme.fg("accent", theme.bold(`pi v${VERSION}`))} ${theme.fg("dim", "·")} ${theme.fg("text", theme.bold(projectName))} `;
      const rightTitle = meta.titleRight
        ? ` ${theme.fg(git.dirty ? "warning" : "success", meta.titleRight)} `
        : "";
      const titleFill = Math.max(1, innerWidth - visibleWidth(leftTitle) - visibleWidth(rightTitle) - 2);
      const topLine =
        visibleWidth(leftTitle) + visibleWidth(rightTitle) + 3 <= innerWidth
          ? `${border("╭─")}${leftTitle}${border("─".repeat(titleFill))}${rightTitle}${border("─╮")}`
          : `${border("╭")}${border("─".repeat(innerWidth))}${border("╮")}`;

      const frame = (body: string): string => {
        const clipped = truncateToWidth(body, contentWidth, "…");
        const pad = Math.max(0, contentWidth - visibleWidth(clipped));
        return `${border("│")} ${clipped}${" ".repeat(pad)} ${border("│")}`;
      };

      const modelBlock = `${theme.fg("muted", "Model")}  ${theme.fg("text", meta.modelSegment)}`;
      const cmdBlock = meta.commandsSegment
        ? `${theme.fg("muted", "Keys")}  ${theme.fg("dim", meta.commandsSegment)}`
        : "";

      const lines = ["", topLine];
      if (cmdBlock && visibleWidth(modelBlock) + visibleWidth(cmdBlock) + 3 <= contentWidth) {
        const gap = contentWidth - visibleWidth(modelBlock) - visibleWidth(cmdBlock);
        lines.push(frame(`${modelBlock}${" ".repeat(gap)}${cmdBlock}`));
      } else {
        lines.push(frame(modelBlock));
        if (cmdBlock) lines.push(frame(cmdBlock));
      }
      lines.push(`${border("╰")}${border("─".repeat(innerWidth))}${border("╯")}`);
      return lines;
    },
  };
}
