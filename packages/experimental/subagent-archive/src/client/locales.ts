/** `subagentArchive` namespace dictionaries. */

/** Dictionary namespace owned by this plugin. */
export const NS = 'subagentArchive'

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'archive': '归档',
  'archive.aria': '归档子智能体 {label}',
  'section': '已归档的子智能体',
  'restore': '恢复',
  'restore.aria': '恢复子智能体 {label}',
  'failed.active': '此子智能体或其子智能体仍在工作，无法归档',
  'failed.archive': '归档失败',
  'failed.restore': '恢复失败',
} as const

/** Keys of the namespace. */
export type SubagentArchiveKey = keyof typeof zh

/** English dictionary. */
export const en: Record<SubagentArchiveKey, string> = {
  'archive': 'Archive',
  'archive.aria': 'Archive subagent {label}',
  'section': 'Archived subagents',
  'restore': 'Restore',
  'restore.aria': 'Restore subagent {label}',
  'failed.active': 'This subagent or one it created is still working and cannot be archived',
  'failed.archive': 'The subagent could not be archived',
  'failed.restore': 'The subagent could not be restored',
}

/** Japanese dictionary. */
export const ja: Record<SubagentArchiveKey, string> = {
  'archive': 'アーカイブ',
  'archive.aria': 'サブエージェント {label} をアーカイブ',
  'section': 'アーカイブ済みのサブエージェント',
  'restore': '元に戻す',
  'restore.aria': 'サブエージェント {label} を元に戻す',
  'failed.active': 'このサブエージェント、またはその配下のサブエージェントが作業中のため、アーカイブできません',
  'failed.archive': 'サブエージェントをアーカイブできませんでした',
  'failed.restore': 'サブエージェントを元に戻せませんでした',
}

/** Spanish dictionary. */
export const es: Record<SubagentArchiveKey, string> = {
  'archive': 'Archivar',
  'archive.aria': 'Archivar el subagente {label}',
  'section': 'Subagentes archivados',
  'restore': 'Restaurar',
  'restore.aria': 'Restaurar el subagente {label}',
  'failed.active': 'Este subagente, o uno creado por él, sigue trabajando y no se puede archivar',
  'failed.archive': 'No se pudo archivar el subagente',
  'failed.restore': 'No se pudo restaurar el subagente',
}

/** French dictionary. */
export const fr: Record<SubagentArchiveKey, string> = {
  'archive': 'Archiver',
  'archive.aria': 'Archiver le sous-agent {label}',
  'section': 'Sous-agents archivés',
  'restore': 'Restaurer',
  'restore.aria': 'Restaurer le sous-agent {label}',
  'failed.active': 'Ce sous-agent, ou un sous-agent qu’il a créé, travaille encore et ne peut pas être archivé',
  'failed.archive': 'Impossible d’archiver le sous-agent',
  'failed.restore': 'Impossible de restaurer le sous-agent',
}

/** German dictionary. */
export const de: Record<SubagentArchiveKey, string> = {
  'archive': 'Archivieren',
  'archive.aria': 'Subagent {label} archivieren',
  'section': 'Archivierte Subagenten',
  'restore': 'Wiederherstellen',
  'restore.aria': 'Subagent {label} wiederherstellen',
  'failed.active': 'Dieser Subagent oder ein von ihm erstellter arbeitet noch und kann nicht archiviert werden',
  'failed.archive': 'Der Subagent konnte nicht archiviert werden',
  'failed.restore': 'Der Subagent konnte nicht wiederhergestellt werden',
}

/** Russian dictionary. */
export const ru: Record<SubagentArchiveKey, string> = {
  'archive': 'Архивировать',
  'archive.aria': 'Архивировать субагента {label}',
  'section': 'Архивированные субагенты',
  'restore': 'Восстановить',
  'restore.aria': 'Восстановить субагента {label}',
  'failed.active': 'Этот субагент или созданный им субагент ещё работает, поэтому его нельзя архивировать',
  'failed.archive': 'Не удалось архивировать субагента',
  'failed.restore': 'Не удалось восстановить субагента',
}

/** Portuguese dictionary. */
export const pt: Record<SubagentArchiveKey, string> = {
  'archive': 'Arquivar',
  'archive.aria': 'Arquivar o subagente {label}',
  'section': 'Subagentes arquivados',
  'restore': 'Restaurar',
  'restore.aria': 'Restaurar o subagente {label}',
  'failed.active': 'Este subagente, ou um criado por ele, ainda está trabalhando e não pode ser arquivado',
  'failed.archive': 'Não foi possível arquivar o subagente',
  'failed.restore': 'Não foi possível restaurar o subagente',
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Copy of the subagent archive controls. */
    'subagentArchive': SubagentArchiveKey
  }
}
