/**
 * 应用日志：容器状态、启停与日志。
 *
 * 单独成菜单而不是塞进「小雅服务」：容器日志只看小雅容器，
 * 而这里看的是应用自身的 server.log（生命周期脚本、后端异常、
 * 各种「可查看应用日志」提示指向的就是它）。两者来源与用途不同。
 */
import type { AppRouteRecord } from '@/types/router'

export const logsRoutes: AppRouteRecord = {
  name: 'AppLogs',
  path: '/logs',
  component: '/logs/index',
  meta: {
    title: 'menus.logs.title',
    keepAlive: true,
    icon: 'ri:file-list-3-line'
  }
}
