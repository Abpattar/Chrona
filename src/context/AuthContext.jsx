import { createContext, useContext, useState, useEffect, useCallback } from 'react'
import { api, getAuthToken, getAuthUser, clearAuthSession } from '../lib/api'

const AuthContext = createContext(null)

export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => getAuthUser())
  const [token, setToken] = useState(() => getAuthToken())
  const [loading, setLoading] = useState(Boolean(getAuthToken()))
  const [activeTimerTask, setActiveTimerTask] = useState(null)

  const refreshProfile = useCallback(async () => {
    if (!getAuthToken()) {
      setLoading(false)
      return
    }
    try {
      const res = await api.me()
      if (res?.user) {
        setUser(res.user)
        localStorage.setItem('chrona_auth_user_v1', JSON.stringify(res.user))
      }
    } catch {
      clearAuthSession()
      setToken('')
      setUser(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    refreshProfile()
  }, [refreshProfile])

  const login = async (email, password) => {
    const res = await api.login(email, password)
    setToken(res.access_token)
    setUser(res.user)
    return res
  }

  const signup = async (email, password, fullName) => {
    const res = await api.signup(email, password, fullName)
    setToken(res.access_token)
    setUser(res.user)
    return res
  }

  const logout = async () => {
    await api.logout()
    setToken('')
    setUser(null)
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        loading,
        isAuthenticated: Boolean(token && user?.id),
        login,
        signup,
        logout,
        refreshProfile,
        activeTimerTask,
        setActiveTimerTask,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
