import { ApiError } from "./ApiError.js";

/*
========================================
IS THIS ERROR SAFE TO SHOW?
----------------------------------------
Safe: errors we raised on purpose for the user
(4xx ApiError), and Express body errors marked
"expose". Anything else may contain internal or
provider details, so the user must not see it.
========================================
*/

const isSafeError = (error) =>
  (error instanceof ApiError || error.expose === true) &&
  error.statusCode >= 400 &&
  error.statusCode < 500;

export { isSafeError };
