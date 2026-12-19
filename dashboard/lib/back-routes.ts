// The paths of back the browser may reach through app/api/back/ (the dashboard's own calls and
// nothing else), per method. Kept apart from the route so a test can check every call the pages
// make against it: a page calling a path missing here gets a 404 "no such endpoint".

const ENV = "environments\\/[a-z0-9][a-z0-9-]{0,63}";
const CREDENTIAL = "credentials\\/[a-z0-9][a-z0-9-]{0,63}";

export type Method = "GET" | "POST" | "PUT" | "DELETE";

export const BACK_ROUTES: Record<Method, RegExp> = {
  GET: new RegExp(`^(me|usage|providers|sandboxes|jobs|refusals|keys|credentials|config|environments|${ENV}|${ENV}\\/(versions|events|builds))$`),
  POST: new RegExp(`^(keys|keys\\/[0-9a-f-]{36}\\/revoke|${ENV}\\/(promote|plan|prepare))$`, "i"),
  PUT: new RegExp(`^(config|onepassword|${CREDENTIAL}|${ENV})$`),
  DELETE: new RegExp(`^(onepassword|${CREDENTIAL}|${ENV})$`),
};

/** Whether the browser may call back's `/v1/<path>` (no query) with `method`. */
export const backRouteAllowed = (method: Method, path: string) => BACK_ROUTES[method].test(path);
