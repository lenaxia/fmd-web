import type { AccountSessionJar } from '../accounts/account-service.js';
import type { ModuleSharedState } from '../engine/facade.js';

/**
 * The account flow's view of the §5.3 module cookie jar (tla/EngineState
 * F4): after a login the jar holds the session the site set (the login
 * ran over it on the engine thread) and is sealed into the account row;
 * at boot that copy is merged back, the way FMD2's
 * TWebsiteModules.LoadFromFile restores module cookies at startup
 * (WebsiteModules.pas:614-621).
 */
export function moduleStateSessionJar(
  moduleState: (moduleId: string) => Promise<ModuleSharedState>,
): AccountSessionJar {
  return {
    read: async (moduleId: string): Promise<string> =>
      (await moduleState(moduleId)).cookies.snapshotSync().settingsText,
    restore: async (moduleId: string, text: string): Promise<void> => {
      (await moduleState(moduleId)).cookies.mergeText(text);
    },
  };
}
