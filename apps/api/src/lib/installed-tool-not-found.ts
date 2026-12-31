/** A name that is no tool of an App this caller may use now: there is none, or its grant is gone. */
export class InstalledToolNotFoundError extends Error{
 constructor(){super('APP_INSTALLED_TOOL_UNAVAILABLE');this.name='InstalledToolNotFoundError';}
}
export const installedToolNotFound=()=>new InstalledToolNotFoundError();
