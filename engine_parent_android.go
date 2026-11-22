package main

import (
	"os"
	"strconv"
	"syscall"
	"time"
)

func init() {
	// The supervisor can be killed before its defer handlers run. Release the
	// engines and their local listeners when Android terminates their parent.
	engineProcessAttributes = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	// ProcessBuilder launches the router directly from the Android service.
	// Drop its listening sockets if the service dies without calling onDestroy.
	if owner, err := strconv.Atoi(os.Getenv("ROUTE_SERVICE_PID")); err == nil && owner > 1 {
		go func() {
			for os.Getppid() == owner {
				time.Sleep(time.Second)
			}
			os.Exit(0)
		}()
	}
}
