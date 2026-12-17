// ===================================================================
// TIPOS DE USUARIO (misma regla que la web: common/util/permissions.js)
// ===================================================================
//   administrador  → user.administrator
//   gerente        → userLimit ≠ 0 y SIN el atributo velozatech.role = 'usuario'
//   usuario normal → velozatech.role = 'usuario' (puede tener userLimit ≠ 0
//                    para crear sus propios usuarios, pero NO es gerente)
//   cliente final  → velozatech.role = 'cliente'
// ===================================================================
const ROLE_ATTRIBUTE = 'velozatech.role';
const NORMAL_USER_ROLE = 'usuario';
const END_CLIENT_ROLE = 'cliente';

const roleOf = (user) => String(user?.attributes?.[ROLE_ATTRIBUTE] || '');
const isAdmin = (user) => Boolean(user?.administrator);
const isManager = (user) =>
    Boolean(user) && !user.administrator && Number(user.userLimit || 0) !== 0 && roleOf(user) !== NORMAL_USER_ROLE;
const isEndClient = (user) => Boolean(user) && !user.administrator && !isManager(user) && roleOf(user) === END_CLIENT_ROLE;
const isNormalUser = (user) => Boolean(user) && !user.administrator && !isManager(user) && !isEndClient(user);

module.exports = { ROLE_ATTRIBUTE, NORMAL_USER_ROLE, END_CLIENT_ROLE, roleOf, isAdmin, isManager, isEndClient, isNormalUser };
