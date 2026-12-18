import type { AppRouteRecord } from '@/types/router'

/**
 * 元数据。
 *
 * 原来的「元数据包 + 任务」两个菜单合并为一个页面：任务列表与日志
 * 放在元数据包页最底部。下载/解压的结果就在任务区，拆成两个菜单
 * 会让用户在两页之间来回确认。
 */
export const metadataRoutes: AppRouteRecord = {
  name: 'MetadataPackages',
  path: '/metadata/packages',
  component: '/metadata/packages',
  meta: {
    title: 'menus.metadata.title',
    keepAlive: true,
    icon: 'ri:database-2-line'
  }
}
