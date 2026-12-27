import { Navigate, useLocation } from 'react-router'
import { readActiveProject } from './activeProject'
import { legacyTarget } from './legacyRoutes'

/** An address of the old section-based navigation, sent to its place in the project. */
export function LegacyRedirect() {
  const { pathname, search, hash } = useLocation()
  return <Navigate to={`${legacyTarget(pathname, search, readActiveProject())}${hash}`} replace />
}
