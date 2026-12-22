import type { AppRouteRecord } from '@/types/router'
import { dashboardRoutes } from './dashboard'
import { accountRoutes } from './account'
import { metadataRoutes } from './metadata'
import { logsRoutes } from './logs'
import { serviceRoutes } from './service'
import { settingsRoutes } from './settings'

/**
 * 菜单顺序：运行概览 → 网盘授权 → 小雅服务 → 元数据 → 高级配置 → 应用日志。
 *
 * 元数据同步已并入「元数据」页的标签页，不再单独占菜单；
 * 高级配置（原设置）放中间偏后，日常操作仍以状态与授权为主。
 */
export const routeModules: AppRouteRecord[] = [
  dashboardRoutes,
  accountRoutes,
  serviceRoutes,
  metadataRoutes,
  settingsRoutes,
  logsRoutes
]
