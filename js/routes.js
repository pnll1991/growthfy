// La navegación, los permisos y los contadores funcionan sin descargar las pantallas.
import { CONNECTIONS_PERMS } from './rbac.js';

export const routes = [
  { id: 'home', path: 'inicio', label: 'Inicio', icon: 'home', group: 'General', order: 10 },
  { id: 'bots', path: 'bots', label: 'Bots', icon: 'sparkles', group: 'General', order: 11, alwaysOn: true, permission: null, badge: () => window.Alpine?.store('counts')?.bots ?? null, demoOnly: true },
  { id: 'crm', path: 'comercial', label: 'Oportunidades', icon: 'funnel', group: 'Comercial', order: 12, permission: ['crm:view'], badge: () => Alpine.store('counts').deals },
  { id: 'proposals', path: 'propuestas', label: 'Propuestas', icon: 'file-text', group: 'Comercial', order: 14, permission: ['crm:view'], badge: () => Alpine.store('counts').proposals },
  { id: 'clients', path: 'clientes', label: 'Clientes', icon: 'building', group: 'Clientes', order: 20, permission: ['clientes:view'], badge: () => Alpine.store('counts').clients },
  { id: 'strategy', path: 'estrategia', label: 'Estrategia', icon: 'target', group: 'Clientes', order: 25, menu: false, parent: 'clients', permission: ['clientes:view', 'contenidos:view'] },
  { id: 'projects', path: 'proyectos', label: 'Proyectos', icon: 'briefcase', group: 'Clientes', order: 30, permission: ['proyectos:view'], badge: () => Alpine.store('counts').projects },
  { id: 'tasks', path: 'tareas', label: 'Tareas', icon: 'tasks', group: 'Operación', order: 40, permission: ['tareas:view', 'tareas:manage', 'horas:own'], badge: () => Alpine.store('counts').tasks },
  { id: 'content', path: 'contenidos', label: 'Contenidos', icon: 'calendar-check', group: 'Operación', order: 45, permission: ['contenidos:view'], badge: () => Alpine.store('counts').content },
  { id: 'time', path: 'horas', label: 'Horas', icon: 'timer', group: 'Operación', order: 50, permission: ['horas:own', 'horas:view_all'] },
  { id: 'capacity', path: 'capacidad', label: 'Capacidad', icon: 'gauge', group: 'Operación', order: 55, permission: ['equipo:view', 'capacidad:manage'] },
  { id: 'invoices', path: 'facturacion', label: 'Facturación', icon: 'receipt', group: 'Finanzas', order: 60, permission: ['facturacion:view'], badge: () => Alpine.store('counts').invoices },
  { id: 'expenses', path: 'gastos', label: 'Gastos', icon: 'wallet', group: 'Finanzas', order: 70, permission: ['gastos:view'] },
  { id: 'reports', path: 'reportes', label: 'Reportes', icon: 'bar-chart', group: a => (a.has('finanzas:view') ? 'Finanzas' : 'Clientes'), order: 75, permission: ['finanzas:view', 'reportes:view'] },
  { id: 'team', path: 'equipo', label: 'Equipo', icon: 'users', group: 'Agencia', order: 80, permission: ['equipo:view'] },
  { id: 'agency', path: 'agencia', label: 'Configuración', icon: 'settings', group: 'Agencia', order: 90, permission: ['agencia:manage'] },
  { id: 'import', dataName: 'importPage', path: 'importar', label: 'Importar datos', icon: 'import', group: 'Agencia', order: 92, permission: ['clientes:manage', 'proyectos:manage', 'horas:own', 'horas:manage_all', 'facturacion:manage'] },
  { id: 'connections', path: 'conexiones', label: 'Conexiones', icon: 'link', group: 'Agencia', order: 93, permission: CONNECTIONS_PERMS },
  { id: 'assistant', label: 'Conectar con IA', icon: 'key', group: 'Agencia', order: 95, hidden: true },
  { id: 'notifications', label: 'Notificaciones', icon: 'bell', group: 'Agencia', order: 96, hidden: true },
  { id: 'dev', path: 'dev', label: 'Consola de desarrollo', icon: 'terminal', group: 'Desarrollo', order: 99, devOnly: true, badge: () => Alpine.store('counts').devNew },
];
