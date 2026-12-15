import { AppRouteRecord } from '@/types/router'
import { dashboardRoutes } from './dashboard'
import { accountRoutes } from './account'
import { metadataRoutes } from './metadata'
import { syncRoutes } from './sync'
import { logsRoutes } from './logs'
import { serviceRoutes } from './service'
import { settingsRoutes } from './settings'

/**
 * 菜单顺序即数组顺序：运行概览 → 网盘授权 → 元数据 → 元数据同步
 * → 小雅服务 → 应用日志 → 设置。
 *
 * 前六项是日常操作路径；设置里是低频的镜像、代理、访问控制，
 * 放最后符合「先看状态、再改配置」的习惯。
 */
export const routeModules: AppRouteRecord[] = [
  dashboardRoutes,
  accountRoutes,
  metadataRoutes,
  syncRoutes,
  serviceRoutes,
  logsRoutes,
  settingsRoutes
]
