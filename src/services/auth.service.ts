import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import * as bcrypt from 'bcryptjs';
import * as dotenv from 'dotenv';
import { DataSource } from 'typeorm';
import { TokenService } from './token.service';
import { CredentialsDTO } from '../dto/credentialsDTO';
import { SesionService } from './sesion.service';
import { CreateSesionDTO } from '../dto/sesionDTO';
import { OperacionService } from './operacion.service';
import { TipoOperacion } from '../entities/tipo-operacion.enum';
import { UsuarioService } from './usuario.service';
import { EstadosSesion } from '../entities/estadosSesiones.enum';
import { EstadosEntidades } from '../entities/estadosEntidades';
import { CambiarContraseñaDTO, RecuperarContraseñaSolicitudDTO } from '../dto/recuperarContraseñaDTO';
import { Cliente } from '../entities/cliente.entity';
import { Usuario } from '../entities/usuario.entity';

dotenv.config();

const saltRounds = parseInt(process.env.HASH_SALT_ROUNDS || '10', 10);

@Injectable()
export class AuthService {
  constructor(
    private readonly usuarioService: UsuarioService,
    private readonly sesionService: SesionService,
    private readonly operacionService: OperacionService,
    private readonly tokenService: TokenService,
    private readonly dataSource: DataSource,
  ) { }

  async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, saltRounds);
  }

  hashResfreshToken(resfresh: string): string {
    return crypto.createHash('sha256').update(resfresh).digest('hex');
  }

  async comparePassword(
    password: string,
    hashedPassword: string,
  ): Promise<boolean> {
    return bcrypt.compare(password, hashedPassword);
  }

  async login(
    credentialsDTO: CredentialsDTO,
    cliente: Cliente,
    req: any
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const { email, password } = credentialsDTO;

    // Buscar el usuario por correo electrónico
    const user = await this.usuarioService.findUsuarioByEmailAndCliente(email, cliente);
    // Verificar si el usuario existe
    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }

    // Comprobar que el usuario esta verificado o dado de baja
    if (!user.verificado || user.estado === EstadosEntidades.BAJA) {
      const usuarioFallido = await this.usuarioService.registrarLoginFallido(user, req);
      throw new UnauthorizedException('User not verified or down');
    }

    // Verificar la contraseña
    const isPasswordValid = await this.comparePassword(
      password,
      user.contraseña,
    );
    if (!isPasswordValid) {
      // Registrar la operación de inicio de sesión fallido
      const usuarioFallido = await this.usuarioService.registrarLoginFallido(user, req);

      if (usuarioFallido.estado === EstadosEntidades.BAJA) {
        throw new UnauthorizedException('Invalid email or password. User blocked, recover password');
      }
      throw new UnauthorizedException('Invalid email or password');
    }

    // Obtener datos para la operacion de inicio de sesión
    const ipAddress = req.ip || req.headers['x-forwarded-for'] || req.connection.remoteAddress;
    const userAgent = req.headers['user-agent'] || 'Unknown';

    // Iniciamos la transacción
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Crear una nueva sesión para el usuario
      const createSesionDTO: CreateSesionDTO = {
        idUsuario: user.idUsuario,
        estado: EstadosSesion.ACTIVA,
        refreshTokenHash: '',
        expiraEn: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      };
      const sesion = await this.sesionService.create(
        createSesionDTO,
        queryRunner.manager,
      );

      // Registrar la operación de inicio de sesión exitoso
      await this.operacionService.create(
        {
          idUsuario: user.idUsuario,
          idCliente: user.idCliente,
          fechaRealizacion: new Date(),
          tipo: TipoOperacion.INICIAR_SESION,
          metadatos: {
            sesionId: sesion.idSesion,
            ipAddress: ipAddress,
            userAgent: userAgent
          },
        },
        queryRunner.manager,
      );

      // Generar los tokens
      const accessToken = this.tokenService.generateAccessToken(
        user,
        sesion.idSesion,
      );
      const refreshToken = this.tokenService.generateRefreshToken(
        user,
        sesion.idSesion,
      );

      // Guardar el hash del RefreshToken en la sesión
      const refreshTokenHash = await this.hashResfreshToken(refreshToken);
      await this.sesionService.updateRefreshTokenHash(
        String(sesion.idSesion),
        refreshTokenHash,
        queryRunner.manager,
      );

      await queryRunner.manager.update(
        Usuario, { idUsuario: user.idUsuario }, { intentosFallidosLogin: 0 },
      );

      // Si todo el circuito se completó con éxito, confirmamo los cambios físicos en la BD
      await queryRunner.commitTransaction();

      return { accessToken, refreshToken };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      // Liberamos el queryRunner del pool de conexiones
      await queryRunner.release();
    }
  }

  async logout(refreshToken: string, req: any): Promise<void> {
    // Obtener datos para la operacion de cierre de sesión
    const ipAddress = req.ip || req.headers['x-forwarded-for'] || req.connection.remoteAddress;
    const userAgent = req.headers['user-agent'] || 'Unknown';

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Verificar y decodificar el RefreshToken
      const payload = await this.tokenService.verifyRefreshToken(refreshToken);
      const sesion = await this.sesionService.findById(
        payload.sesionId,
        queryRunner.manager,
      );
      if (!sesion) {
        throw new UnauthorizedException('Session not found');
      }
      const sesionId = payload.sesionId;

      // Verificar si la sesión está activa
      const isActive = sesion.estado === 'A';
      if (!isActive) {
        throw new UnauthorizedException('Session is already inactive');
      }

      // Verificar si el hash del RefreshToken coincide con el almacenado en la sesión
      const hashRefreshToken = this.hashResfreshToken(refreshToken);
      if (hashRefreshToken !== sesion.refreshTokenHash) {
        throw new UnauthorizedException('Invalid refresh token');
      }

      // Actualizar el estado de la sesión a inactiva
      sesion.refreshTokenHash = '';
      sesion.estado = EstadosSesion.INVALIDA;
      await this.sesionService.updateSesion(sesion, queryRunner.manager);

      // Registrar la operación de cierre de sesión
      await this.operacionService.create(
        {
          idUsuario: payload.userId,
          idCliente: payload.clientId,
          fechaRealizacion: new Date(),
          tipo: TipoOperacion.CERRAR_SESION,
          metadatos: {
            sesionId: sesionId,
            ipAddress: ipAddress,
            userAgent: userAgent
          },
        },
        queryRunner.manager,
      );
      // Si todo el circuito se completó con éxito, confirmamo los cambios físicos en la BD
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();

      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async solicitarRecuperarContraseña(recuperarDTO: RecuperarContraseñaSolicitudDTO, cliente: Cliente, req: any): Promise<string> {
    //Obtener usuario con correo
    const usuarioRecuperar = await this.usuarioService.findUsuarioByEmailAndCliente(recuperarDTO.correo, cliente);

    //Verificar que el usuario existe
    if (!usuarioRecuperar) {
      throw new NotFoundException("No existe un usuario con ese correo")
    }
    if (!usuarioRecuperar.verificado ||
        (usuarioRecuperar.estado === EstadosEntidades.BAJA &&
        !usuarioRecuperar.bloqueadoPorSeguridad)) {
      throw new BadRequestException('La cuenta no admite recuperación');
    }

    //Obtener token de recuperacion de clave
    const token = this.tokenService.generateRecuperarToken(usuarioRecuperar)

    await this.usuarioService.solicitudCambioContraseña(usuarioRecuperar, token, req);

    return token;
  }

  async confirmarCambioContraseña(userId: string, cambiarContraña: CambiarContraseñaDTO, req: any): Promise<void> {
    const user = await this.usuarioService.findUsuarioById(userId);
    if (!user) {
      throw new NotFoundException("Usuario no encontrado");
    }
    if (!user.verificado) {
      throw new ConflictException("Usuario no verificado")
    }

    const contraseñaHash = await this.hashPassword(cambiarContraña.contraseña);

    user.contraseña = contraseñaHash;
    user.recuperacionTokenHash = "";

    // Obtener datos para la operacion de cierre de sesión
    const ipAddress = req.ip || req.headers['x-forwarded-for'] || req.connection.remoteAddress;
    const userAgent = req.headers['user-agent'] || 'Unknown';

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const actual = await queryRunner.manager.findOne(Usuario, {
        where: { idUsuario: userId },
        lock: { mode: 'pessimistic_write' },
      });
      // Rechaza el token si otra operación ya lo usó o anuló
      if (!actual || actual.recuperacionTokenHash !== req.user.recuperacionTokenHash) {
        throw new UnauthorizedException('Token de recuperación inválido');
      }
      if (!actual.verificado ||
          (actual.estado === EstadosEntidades.BAJA && !actual.bloqueadoPorSeguridad)) {
        throw new UnauthorizedException('La cuenta no admite recuperación');
      }

      actual.contraseña = contraseñaHash;
      actual.estado = EstadosEntidades.ALTA;
      actual.bloqueadoPorSeguridad = false;
      actual.intentosFallidosLogin = 0;
      actual.recuperacionTokenHash = '';

      await this.operacionService.create(
        {
          idUsuario: actual.idUsuario,
          idCliente: actual.idCliente,
          fechaRealizacion: new Date(),
          tipo: TipoOperacion.CAMBIAR_CONTRASENA,
          metadatos: { cliente: actual.idCliente, ipAddress, userAgent },
        },
        queryRunner.manager,
      );
      await this.usuarioService.saveUsuario(actual, queryRunner.manager);
      await this.sesionService.revokeAllByUser(actual.idUsuario, queryRunner.manager);
      await queryRunner.commitTransaction();
    } catch (err) {
      await queryRunner.rollbackTransaction();

      throw err;
    } finally {
      await queryRunner.release();
    }
  }
}